import {
  appendFile,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  type LaunchPlan,
  type Platform,
  platforms,
  type StackAdapter,
} from "./adapter.js";
import {
  builtApk,
  builtApp,
  builtAppId,
  readBuildRecord,
  whyBuild,
  writeBuildRecord,
} from "./buildrecord.js";
import { detect } from "./detect.js";
import { axeBackend } from "./device/axe.js";
import { detectEnvironment, untilReadable } from "./device/backend.js";
import {
  adbDevices,
  avdName,
  deviceAbi,
  emulatorPorts,
  installApk,
  listAvds,
  pickAvd,
  pickEmulatorPort,
  reversePort,
  serialOf,
  startApp,
  startEmulator,
  startLogcat,
  untilBooted,
} from "./emulator.js";
import {
  derivedDataPath,
  diskMB,
  pickPort,
  xcodebuildShim,
} from "./isolate.js";
import { launchesIn } from "./jobstore.js";
import {
  buildTiming,
  errorLines,
  type Fix,
  firstErrors,
  knownCause,
  lastLines,
  onlyOpenFailed,
} from "./log.js";
import { startCapture, stopCaptures } from "./logs.js";
import { confirm, reserve, worktreeKey } from "./owned.js";
import { type LoggedProcess, startLogged, untilExitOrIdle } from "./process.js";
import { inspectProject } from "./project.js";
import { loadAdapter } from "./registry.js";
import {
  bundleFailures,
  bundlesServed,
  earlierLaunch,
  runningPid,
  sendReload,
  untilBundled,
} from "./reload.js";
import type { LaunchResult } from "./result.js";
import {
  appAccessibilityOn,
  appInstalled,
  boot,
  cloneDevice,
  type Device,
  enableAppAccessibility,
  installApp,
  launchApp,
  listDevices,
  newerThan,
  pickDevice,
  plainKeyboard,
  removeSimulator,
  simulatorSdk,
  terminateApp,
} from "./simulator.js";
import { stateDir } from "./state.js";
import { runTool } from "./tool.js";

const metroStartSeconds = 120;
const stopSeconds = 10;
// A build stops when its log has not grown for buildIdleSeconds (a hang), or
// after the total limit. A slow build that still prints goes on (decision 0014).
const defaultTimeoutSeconds = 3600;
const buildIdleSeconds = 600;
// How long AXe may take to read the screen after the app started, about twice
// the slowest measurement: first launch 7.8 to 51.4 s on CI iOS 26 and up to
// 86 s on iOS 27.1; relaunch 5.9 to 31.3 s.
const screenReadSeconds = 180;
// An empty tree this long after the app started means accessibility is off.
const emptyTreeSeconds = 5;
// How long a reload may take to show a new bundle request in the dev server log.
const bundleSeconds = 60;
// How long an Expo app on Android may take to get its first bundle: the dev
// server builds it on the first request. A hang limit, not a speed target.
const androidBundleSeconds = 300;
// How long an emulator may take to boot: a hang limit, not a speed target. A cold
// boot on a 4-core CI runner took about 75 s (decision 0015).
const emulatorBootSeconds = 600;

export type LaunchOptions = {
  dir?: string;
  // Default: iOS when the project targets it, else Android.
  platform?: Platform;
  // A command run in the project folder before anything reads its native
  // project, such as the `make` that generates it (XcodeGen, Tuist, Bazel).
  prepare?: string;
  // iOS: the scheme to build, and its configuration. Default: the scheme named
  // like the project, or the only one; the configuration its Run action uses.
  scheme?: string;
  configuration?: string;
  // iOS: the simulator to clone for this worktree, by name or UDID. Default:
  // the newest shut-down iPhone. Android: the AVD to run. Default: the first
  // one listed. Ignored once the worktree has its own device.
  device?: string;
  // How long the build may take.
  timeoutSeconds?: number;
  // Internal: reuse another worktree's simulator, port and DerivedData (#272).
  ownerRoot?: string;
  // Internal: keep writing to an existing run's log folder when restoring (#272).
  logDir?: string;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function metroRunning(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://localhost:${port}/status`, {
      signal: AbortSignal.timeout(2000),
    });
    return (await response.text()).includes("packager-status:running");
  } catch {
    return false;
  }
}

// Process groups with a process that listens on `port`; none when nothing does.
async function listeningGroups(port: number): Promise<number[]> {
  try {
    const { stdout } = await runTool(
      "lsof",
      "lsof",
      ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fg"],
      60,
    );
    return stdout
      .split("\n")
      .filter((line) => line.startsWith("g"))
      .map((line) => Number(line.slice(1)));
  } catch {
    return [];
  }
}

// Stops the dev server that an earlier launch in this worktree left on `port`.
// Only a recorded process group that still listens on the port is signalled,
// so a reused pid or a server EMD did not start is never touched. Stopped, not
// reused: it can serve an older config, and its log is in the earlier run.
export async function stopEarlierServer(
  root: string,
  port: number,
): Promise<void> {
  const recorded = new Set(
    launchesIn(root).flatMap(({ metro }) =>
      metro?.port === port ? [metro.pid] : [],
    ),
  );
  if (recorded.size === 0) return;
  const ours = async () =>
    (await listeningGroups(port)).filter((group) => recorded.has(group));
  for (const group of await ours()) {
    try {
      process.kill(-group, "SIGTERM");
    } catch {}
  }
  const deadline = Date.now() + stopSeconds * 1000;
  while (Date.now() < deadline && (await ours()).length > 0) await sleep(250);
}

async function untilReady(
  ready: () => Promise<boolean>,
  exited: Promise<number>,
  seconds: number,
): Promise<"ready" | "exited" | "timeout"> {
  let gone = false;
  void exited.then(() => {
    gone = true;
  });
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await ready()) return "ready";
    if (gone) return "exited";
    await sleep(1000);
  }
  return "timeout";
}

const errorMessageLines = (error: unknown) =>
  String(error).split("\n").slice(0, 3);

// This launch's folder for its build, server and app logs.
const runDir = (root: string) =>
  join(
    stateDir(),
    "runs",
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${basename(root)}`,
  );

const logTail = async (path: string): Promise<string[]> =>
  firstErrors(await readFile(path, "utf8").catch(() => ""));

// Starts the dev server on `port` and waits until it answers. Returns the
// process, or why it did not start. With CI set Metro does not watch files, so
// an edit never reaches the next bundle: the server runs without it. It has no
// terminal (stdin is closed), so it asks nothing.
async function startServer(
  command: string,
  root: string,
  port: number,
  logPath: string,
  env: Record<string, string>,
): Promise<LoggedProcess | { reason: string; errors: string[] }> {
  const metro = startLogged(command, {
    cwd: root,
    logPath,
    env: { ...env, CI: undefined },
  });
  const state = await untilReady(
    () => metroRunning(port),
    metro.exited,
    metroStartSeconds,
  );
  if (state === "ready") return metro;
  metro.kill();
  return {
    reason:
      state === "exited"
        ? "The dev server exited before it was ready."
        : `The dev server was not ready after ${metroStartSeconds}s.`,
    errors: await logTail(logPath),
  };
}

// Runs the build and install. Returns why it failed; undefined when the app is
// installed.
async function runBuild(
  command: string,
  cwd: string,
  logPath: string,
  env: Record<string, string>,
  options: LaunchOptions,
  step = "build",
): Promise<
  | { reason: string; errors?: string[]; lastLines?: string[]; fix?: Fix }
  | undefined
> {
  const seconds = options.timeoutSeconds ?? defaultTimeoutSeconds;
  const idle = Math.min(buildIdleSeconds, seconds);
  const build = startLogged(command, { cwd, logPath, env });
  const outcome = await untilExitOrIdle(build.exited, logPath, idle, seconds);
  if (outcome === 0) return undefined;
  build.kill();
  const text = await readFile(logPath, "utf8").catch(() => "");
  if (outcome === "timeout" || outcome === "idle") {
    const errors = errorLines(text);
    return {
      reason:
        outcome === "timeout"
          ? `The ${step} did not finish in ${seconds}s.`
          : `The ${step} log did not grow for ${idle}s, so the ${step} looked hung and was stopped.`,
      ...(errors.length > 0 ? { errors } : { lastLines: lastLines(text) }),
    };
  }
  // Expo's own open step timed out after the install; EMD opens the app next.
  if (onlyOpenFailed(text)) return undefined;
  const known = knownCause(text);
  if (known) return { ...known, errors: firstErrors(text) };
  const reason = text.includes("\u203a Build Succeeded")
    ? `The app compiled, but the install or open step failed (exit ${outcome}).`
    : `The ${step} failed (exit ${outcome}).`;
  return { reason, errors: firstErrors(text) };
}

// After a build, xcodebuild's timing from the raw log Expo writes to
// <app>/.expo/xcodebuild.log (#208): appends the slowest steps to build.log and
// returns xcodebuild's total. A log older than the build gives nothing.
export async function recordTiming(
  root: string,
  buildLog: string,
  since: number,
): Promise<number | undefined> {
  const raw = join(root, ".expo", "xcodebuild.log");
  try {
    if ((await stat(raw)).mtimeMs < since) return undefined;
    const timing = buildTiming(await readFile(raw, "utf8"));
    if (!timing) return undefined;
    const lines = [
      `EMD: xcodebuild took ${timing.seconds ?? "an unknown number of"} s. Its slowest steps:`,
      ...timing.slowest.map(
        (s) => `EMD:   ${s.step} (${s.tasks} tasks): ${s.seconds} s`,
      ),
    ];
    await appendFile(buildLog, `\n${lines.join("\n")}\n`);
    return timing.seconds;
  } catch {
    return undefined;
  }
}

export async function launch(
  options: LaunchOptions = {},
  report: (step: string) => void = () => {},
): Promise<LaunchResult> {
  const started = Date.now();
  const tenths = (ms: number) => Math.round(ms / 100) / 10;
  const seconds = () => tenths(Date.now() - started);
  // Seconds each phase took, in order, under a short name (#203). A phase ends
  // when the next one starts or the launch returns. A phase that runs twice adds up.
  const phases: Record<string, number> = {};
  let current: { name: string; at: number } | undefined;
  const endPhase = () => {
    if (current) {
      phases[current.name] = tenths(
        (phases[current.name] ?? 0) * 1000 + Date.now() - current.at,
      );
    }
    current = undefined;
    return phases;
  };
  const phase = (name: string, step: string) => {
    endPhase();
    current = { name, at: Date.now() };
    report(step);
  };
  phase("project", "checking the project");
  const detected = await detect(options.dir);
  const { root } = detected;
  const owner = options.ownerRoot ? resolve(options.ownerRoot) : root;
  const unsupported = (reason: string): LaunchResult => ({
    verdict: "unsupported",
    root,
    reason,
  });
  const failed = (reason: string, rest: Partial<LaunchResult> = {}) =>
    ({
      verdict: "failed",
      root,
      reason,
      seconds: seconds(),
      phases: endPhase(),
      ...rest,
    }) as const;

  if (detected.verdict !== "detected" || !detected.stack) {
    return unsupported("No supported mobile project found here.");
  }
  const adapter = await loadAdapter(detected.stack);
  // Default: the first platform, iOS before Android, that the project targets
  // and EMD launches it on.
  const platform =
    options.platform ??
    platforms.find(
      (p) => detected.platforms?.includes(p) && adapter.launches.includes(p),
    ) ??
    detected.platforms?.[0] ??
    "ios";
  const name = platform === "ios" ? "iOS" : "Android";
  if (!detected.platforms?.includes(platform)) {
    return unsupported(`The project does not target ${name}.`);
  }
  if (!adapter.launches.includes(platform)) {
    return unsupported(
      `EMD does not launch ${detected.stack} apps on ${name} yet.`,
    );
  }
  if (detected.problem) return unsupported(detected.problem);
  if (detected.needsPrepare && !options.prepare) {
    return unsupported(detected.needsPrepare);
  }
  if (platform === "ios" && process.platform !== "darwin") {
    return unsupported("iOS simulators need macOS.");
  }
  // The project's own setup step, such as `make`, runs before anything reads
  // the native project it may write.
  const logDir = options.logDir ?? runDir(root);
  if (options.prepare) {
    phase("prepare", "running the prepare command");
    const failure = await runBuild(
      options.prepare,
      root,
      join(logDir, "prepare.log"),
      {},
      options,
      "prepare command",
    );
    if (failure) {
      const { reason, ...details } = failure;
      return failed(reason, { logDir, ...details });
    }
  }
  if (platform === "android") {
    return launchAndroid(root, adapter, logDir, options, {
      phase,
      failed,
      unsupported,
      done: () => ({ seconds: seconds(), phases: endPhase() }),
    });
  }
  // Without an ID, Expo's own build sets one (ios.bundleIdentifier) and the
  // ID is read again after it. EMD writes nothing to the app config.
  let appId = detected.appIds?.ios;

  // Each worktree gets its own simulator, DerivedData and Metro port, recorded
  // as EMD-owned before they exist (decision 0006).
  const prefix = "emd-";
  let device: Device | undefined;
  let port: number;
  let derivedData: string;
  let shimDir: string;
  try {
    const devices = await listDevices();
    const sdk = await simulatorSdk();
    const name = `${prefix}${worktreeKey(owner)}`;
    const simulator = await reserve(owner, "simulator", () => name);
    device = devices.find(
      (d) => d.id === simulator.id || d.name === simulator.id,
    );
    // A clone on a runtime newer than the selected Xcode's SDK does not build
    // (#122). It is EMD's own, so it is replaced, not reused.
    if (device && sdk && newerThan(device, sdk)) {
      phase(
        "replace",
        `replacing the simulator: iOS ${device.version.join(".")} is newer than Xcode's iOS ${sdk.join(".")} SDK`,
      );
      await removeSimulator(device);
      device = undefined;
    }
    if (!device) {
      const base = pickDevice(
        devices.filter(
          (d) => !d.name.startsWith(prefix) && d.state !== "Booted",
        ),
        options.device,
        sdk,
      );
      if (!base) {
        return failed(
          options.device
            ? `No shut-down simulator matches "${options.device}" to clone.`
            : "No shut-down iPhone simulator is available to clone.",
        );
      }
      phase("clone", "cloning a simulator");
      const id = await cloneDevice(base, name);
      device = {
        id,
        name,
        state: "Shutdown",
        version: base.version,
      };
    }
    if (simulator.state !== "owned" || simulator.id !== device.id) {
      confirm(owner, "simulator", device.id);
    }
    port = Number((await reserve(owner, "port", pickPort)).id);
    derivedData = (
      await reserve(owner, "derivedData", () => derivedDataPath(owner))
    ).id;
    await mkdir(derivedData, { recursive: true });
    confirm(owner, "derivedData");
    shimDir = xcodebuildShim(owner, derivedData);
  } catch (error) {
    return failed(
      "Could not set up this worktree's simulator and build folders.",
      {
        errors: String(error).split("\n").slice(0, 3),
      },
    );
  }

  let plan: LaunchPlan | string | undefined;
  try {
    plan = await adapter.launchPlan(await inspectProject(root), {
      dir: root,
      platform: "ios",
      deviceId: device.id,
      port,
      ...(options.scheme && { scheme: options.scheme }),
      ...(options.configuration && { configuration: options.configuration }),
    });
  } catch (error) {
    return failed("Could not plan the build.", {
      errors: String(error).split("\n").slice(0, 3),
    });
  }
  if (typeof plan === "string") return unsupported(plan);
  if (!plan) return unsupported(`${detected.stack} cannot launch on iOS.`);
  // Without a dev server the build only builds, and EMD installs the app.
  const { server, build } = plan;

  const buildLog = join(logDir, "build.log");
  const metroLog = join(logDir, "metro.log");
  const where = {
    platform: "ios" as const,
    device: { id: device.id, name: device.name },
    logDir,
  };
  const sizes = async () => ({
    derivedData: await diskMB(derivedData),
    simulator: await diskMB(
      join(homedir(), "Library/Developer/CoreSimulator/Devices", device.id),
    ),
  });
  // A failure after the reservations still reports what they hold.
  const stuck = async (reason: string, rest: Partial<LaunchResult> = {}) =>
    failed(reason, {
      ...where,
      port,
      derivedData,
      diskMB: await sizes(),
      ...rest,
    });

  phase("boot", "booting the simulator");
  try {
    await boot(device);
  } catch (error) {
    // On a loaded machine a boot passes its limit; on its own runner the same
    // simulator booted (#280).
    return stuck("The simulator did not boot.", {
      errors: String(error).split("\n").slice(0, 3),
      fix: {
        do: "Close other simulators and heavy apps, then launch again.",
        safe: false,
      },
    });
  }

  // Reuse the installed build when nothing native changed. A fingerprint that
  // cannot be computed means a normal build. A stack without one always
  // builds; xcodebuild's own build is incremental.
  let fingerprint: string | undefined;
  let why: string | undefined = adapter.fingerprint
    ? undefined
    : "this stack builds on every launch";
  try {
    fingerprint = await adapter.fingerprint?.(root, "ios");
  } catch (error) {
    why = `fingerprint failed: ${String(error).split("\n")[0]}`;
  }

  // A running app, a running dev server of this worktree and an unchanged
  // fingerprint: reload the app. Without a new bundle request in the log the
  // reload did not happen, and the launch goes on as a relaunch.
  let reloadFailed: string | undefined;
  const earlier =
    fingerprint === undefined || owner !== root || options.logDir !== undefined
      ? undefined
      : earlierLaunch(root, port, await listeningGroups(port));
  if (
    earlier?.appId &&
    earlier.logDir &&
    fingerprint !== undefined &&
    whyBuild(readBuildRecord(derivedData), { fingerprint, port }, true) ===
      undefined &&
    (await metroRunning(port))
  ) {
    const pid = await runningPid(device, earlier.appId);
    if (pid !== undefined) {
      phase("reload", "reloading the app");
      const before = await bundlesServed(earlier.logDir);
      // The reload starts a new run, as a relaunch does: its own folder and log
      // window, open before the message so no line of the reloaded app is missed.
      let reloadCapture: LoggedProcess | undefined;
      try {
        await mkdir(logDir, { recursive: true });
        await stopCaptures(root);
        reloadCapture = await startCapture(device.id, earlier.appId, logDir);
        await symlink(
          await realpath(join(earlier.logDir, "metro.log")),
          metroLog,
        );
        await sendReload(port);
        if (
          (await untilBundled(earlier.logDir, before, bundleSeconds)) ===
          "bundled"
        ) {
          const axe = (await detectEnvironment()).axe;
          phase("screen", "waiting for the screen");
          const screen = axe
            ? await untilReadable(
                () => axeBackend.readScreen(device.id, axe),
                screenReadSeconds,
              )
            : undefined;
          return {
            verdict: "launched",
            root,
            ...where,
            appId: earlier.appId,
            ...(screen && { screen }),
            appPid: pid,
            build: { action: "reloaded" },
            ...(earlier.metro && { metro: earlier.metro }),
            logStream: { pid: reloadCapture.pid },
            derivedData,
            diskMB: await sizes(),
            seconds: seconds(),
            phases: endPhase(),
          };
        }
        reloadFailed = `no new bundle request ${bundleSeconds}s after the reload message`;
      } catch (error) {
        reloadFailed = `the reload message failed: ${String(error).split("\n")[0]}`;
      }
      reloadCapture?.kill();
    }
  }

  if (reloadFailed !== undefined) {
    // The relaunch writes its own dev server log in the same folder.
    await rm(metroLog, { force: true });
    await rm(join(logDir, "app.ndjson"), { force: true });
  }
  await stopEarlierServer(owner, port);
  if (server && (await metroRunning(port))) {
    return stuck(
      `Port ${port} already serves a dev server. Stop it and retry.`,
    );
  }
  await stopCaptures(owner);
  // Runs while the dev server starts, so it costs no time, and ends before the
  // app starts. A failed write is not a launch failure: `type` still checks
  // its text.
  const keyboard = plainKeyboard(device).catch(() => {});
  const env = {
    CI: "1",
    RCT_METRO_PORT: String(port),
    PATH: `${shimDir}:${process.env.PATH}`,
  };
  let metro: LoggedProcess | undefined;
  if (server) {
    phase("server", "starting the dev server");
    const started = await startServer(server, root, port, metroLog, env);
    if ("reason" in started) {
      return stuck(started.reason, { errors: started.errors });
    }
    metro = started;
  }

  await keyboard;
  confirm(owner, "port");
  if (fingerprint !== undefined) {
    why = whyBuild(
      readBuildRecord(derivedData),
      { fingerprint, port },
      appId !== undefined && (await appInstalled(device, appId)),
    );
  }
  const reused = why === undefined;
  // Builds and installs the app; returns the launch result when it fails.
  let xcodebuildSeconds: number | undefined;
  const buildApp = async (): Promise<LaunchResult | undefined> => {
    phase("build", "building and installing the app");
    const buildStarted = Date.now();
    const failure = await runBuild(build, root, buildLog, env, options);
    xcodebuildSeconds = await recordTiming(root, buildLog, buildStarted);
    if (failure) {
      metro?.kill();
      const { reason, ...details } = failure;
      return stuck(reason, details);
    }
    if (!server) {
      const app = builtApp(derivedData);
      try {
        if (!app) throw new Error("no single .app in DerivedData");
        await installApp(device, app);
      } catch (error) {
        return stuck("Built, but installing the app failed.", {
          errors: String(error).split("\n").slice(0, 3),
        });
      }
    }
    if (fingerprint !== undefined) {
      try {
        writeBuildRecord(derivedData, { fingerprint, port });
      } catch {}
    }
  };
  // The fingerprint and port match but the app is gone from the simulator: the
  // build in DerivedData installs in seconds. Build only if that is not possible.
  let installedAgain = false;
  if (reused) {
    phase("reuse", "reusing the installed build");
  } else {
    const earlierApp =
      why === "app not installed" && appId !== undefined
        ? builtApp(derivedData)
        : undefined;
    if (earlierApp) {
      phase("install", "installing the earlier build");
      try {
        await installApp(device, earlierApp);
        installedAgain = true;
      } catch (error) {
        why = `app not installed; install failed: ${String(error).split("\n")[0]}`;
      }
    }
    if (!installedAgain) {
      const failure = await buildApp();
      if (failure) return failure;
    }
  }

  // An ID the build wrote to the app config (Expo), else the built app's own.
  let appIdSet: string | undefined;
  if (appId === undefined) {
    appIdSet = (await detect(root)).appIds?.ios;
    appId = appIdSet ?? (await builtAppId(derivedData));
    if (appId === undefined) {
      metro?.kill();
      return stuck(
        "The build finished, but neither the app config nor the built app names an iOS app ID.",
        { errors: await logTail(buildLog) },
      );
    }
    // The config changed, so the fingerprint did too. A failure here only costs
    // one rebuild on the next launch.
    if (appIdSet && adapter.fingerprint) {
      try {
        fingerprint = await adapter.fingerprint(root, "ios");
        writeBuildRecord(derivedData, { fingerprint, port });
      } catch {}
    }
  }

  const captureFailed = (error: unknown) => {
    metro?.kill();
    return stuck("Built, but could not capture the app's log.", {
      errors: String(error).split("\n").slice(0, 3),
    });
  };
  phase("open", "launching the app");
  let capture: LoggedProcess;
  try {
    capture = await startCapture(device.id, appId, logDir);
  } catch (error) {
    if (!reused && !installedAgain) return captureFailed(error);
    // The reused or installed build's app cannot be read: build once and try
    // again. The reason keeps the error, so a rebuild says what caused it.
    why = `installed app could not be read: ${String(error).split("\n")[0]}`;
    installedAgain = false;
    const failure = await buildApp();
    if (failure) return failure;
    phase("open", "launching the app");
    try {
      capture = await startCapture(device.id, appId, logDir);
    } catch (again) {
      return captureFailed(again);
    }
  }
  let appPid: number;
  try {
    // A running app still talks to the dev server it started with; a restart
    // makes it load the new JavaScript from this one. A native app restarts so
    // the new build runs.
    if (why === undefined || !server) await terminateApp(device, appId);
    appPid = await launchApp(device, appId);
  } catch (error) {
    capture.kill();
    metro?.kill();
    return stuck(
      `${why === undefined ? "Reused the build" : "Built"}, but launching ${appId} failed.`,
      {
        errors: String(error).split("\n").slice(0, 3),
      },
    );
  }

  const axe = (await detectEnvironment()).axe;
  phase("screen", "waiting for the screen");
  // This device is EMD's own clone. On some iOS versions AXe reads an empty
  // tree until application accessibility is on, and only an app that starts
  // after the write sees it. An AXe error never triggers the write.
  const screen = axe
    ? await untilReadable(
        () => axeBackend.readScreen(device.id, axe),
        screenReadSeconds,
        {
          afterSeconds: emptyTreeSeconds,
          act: async () => {
            if (await appAccessibilityOn(device)) return;
            await enableAppAccessibility(device);
            await terminateApp(device, appId);
            appPid = await launchApp(device, appId);
          },
        },
      )
    : undefined;

  return {
    verdict: "launched",
    root,
    ...where,
    appId,
    ...(appIdSet && { appIdSet }),
    ...(reloadFailed && { reloadFailed }),
    ...(screen && { screen }),
    appPid,
    build:
      why === undefined
        ? { action: "reused" }
        : {
            action: installedAgain ? "installed" : "built",
            reason: why,
            ...(xcodebuildSeconds !== undefined && { xcodebuildSeconds }),
          },
    ...(metro && { metro: { pid: metro.pid, port } }),
    logStream: { pid: capture.pid },
    derivedData,
    diskMB: await sizes(),
    seconds: seconds(),
    phases: endPhase(),
  };
}

type Steps = {
  phase: (name: string, step: string) => void;
  failed: (reason: string, rest?: Partial<LaunchResult>) => LaunchResult;
  unsupported: (reason: string) => LaunchResult;
  done: () => { seconds: number; phases: Record<string, number> };
};

// Builds the debug APK, installs it on this worktree's emulator and opens the
// app. The emulator runs the base AVD read-only on the worktree's own port
// (decision 0015) and keeps running for the next launch. With a dev server
// (Expo), the server starts first, the emulator reaches it through adb
// reverse, and launch waits until the app has its JavaScript. Gradle's own
// build is incremental, so every launch builds.
async function launchAndroid(
  root: string,
  adapter: StackAdapter,
  logDir: string,
  options: LaunchOptions,
  { phase, failed, unsupported, done }: Steps,
): Promise<LaunchResult> {
  const owner = options.ownerRoot ? resolve(options.ownerRoot) : root;
  let emulatorPort: string;
  let port: number;
  try {
    emulatorPort = (
      await reserve(owner, "emulator", async (taken) =>
        pickEmulatorPort(
          new Set([...taken, ...emulatorPorts(await adbDevices())]),
        ),
      )
    ).id;
    port = Number((await reserve(owner, "port", pickPort)).id);
  } catch (error) {
    return failed("Could not set up this worktree's emulator.", {
      errors: errorMessageLines(error),
    });
  }

  const metroLog = join(logDir, "metro.log");
  const serial = serialOf(emulatorPort);
  const where = {
    platform: "android" as const,
    device: { id: serial, name: serial },
    logDir,
  };
  const stuck = (reason: string, error?: unknown) =>
    failed(reason, {
      ...where,
      ...(error !== undefined && { errors: errorMessageLines(error) }),
    });

  let abi: string;
  try {
    const state = (await adbDevices()).find((d) => d.serial === serial)?.state;
    if (state !== "device") {
      phase("boot", "booting the emulator");
      if (state === undefined) {
        const avd = pickAvd(await listAvds(), options.device);
        if (!avd) {
          return stuck(
            options.device
              ? `No Android virtual device (AVD) is named "${options.device}".`
              : "No Android virtual device (AVD) exists. Create one in Android Studio's Device Manager.",
          );
        }
        startEmulator(avd, emulatorPort, join(logDir, "emulator.log"));
        confirm(owner, "emulator", undefined, avd);
      }
      await untilBooted(serial, emulatorBootSeconds);
    }
    where.device.name = await avdName(serial);
    abi = await deviceAbi(serial);
  } catch (error) {
    return stuck("The emulator did not boot.", error);
  }

  let plan: LaunchPlan | string | undefined;
  try {
    plan = await adapter.launchPlan(await inspectProject(root), {
      dir: root,
      platform: "android",
      deviceId: serial,
      port,
      abi,
    });
  } catch (error) {
    return stuck("Could not plan the build.", error);
  }
  if (typeof plan === "string") return unsupported(plan);
  const output = plan?.output;
  if (!plan || !output) {
    return unsupported(`${adapter.id} gave no Android build output.`);
  }

  // The server starts before the build, as on iOS: the app asks it for its
  // JavaScript as soon as it opens.
  let metro: LoggedProcess | undefined;
  let beforeBundles = 0;
  let beforeFailures = 0;
  const stop = () => metro?.kill();
  if (plan.server) {
    await stopEarlierServer(owner, port);
    if (await metroRunning(port)) {
      return stuck(
        `Port ${port} already serves a dev server. Stop it and retry.`,
      );
    }
    beforeBundles = await bundlesServed(logDir);
    beforeFailures = await bundleFailures(logDir);
    phase("server", "starting the dev server");
    const started = await startServer(plan.server, root, port, metroLog, {});
    if ("reason" in started) {
      return failed(started.reason, { ...where, errors: started.errors });
    }
    metro = started;
    confirm(owner, "port");
  }

  phase("build", "building the app");
  const failure = await runBuild(
    plan.build,
    root,
    join(logDir, "build.log"),
    { CI: "1" },
    options,
  );
  if (failure) {
    stop();
    const { reason, ...details } = failure;
    return failed(reason, { ...where, ...details });
  }
  let built: { apk: string; appId: string };
  try {
    built = builtApk(join(root, output));
  } catch (error) {
    stop();
    return stuck("Built, but EMD could not find the APK.", error);
  }
  phase("install", "installing the app");
  try {
    await installApk(serial, built.apk);
    if (metro) await reversePort(serial, port);
  } catch (error) {
    stop();
    return stuck("Built, but installing the APK failed.", error);
  }
  phase("open", "launching the app");
  // The capture starts before the app, so no line of its start is missed.
  let capture: LoggedProcess;
  try {
    await stopCaptures(owner);
    capture = await startLogcat(serial, join(logDir, "app.logcat"));
  } catch (error) {
    stop();
    return stuck("Built, but could not capture the app's log.", error);
  }
  let appPid: number;
  try {
    appPid = await startApp(serial, built.appId);
  } catch (error) {
    capture.kill();
    stop();
    return stuck(`Built, but launching ${built.appId} failed.`, error);
  }
  if (metro) {
    phase("bundle", "waiting for the app's JavaScript");
    const bundle = await untilBundled(
      logDir,
      beforeBundles,
      androidBundleSeconds,
      beforeFailures,
    );
    if (bundle !== "bundled") {
      capture.kill();
      stop();
      return failed(
        bundle === "failed"
          ? "The app opened, but the dev server could not build its JavaScript."
          : `The app opened, but did not get its JavaScript from the dev server in ${androidBundleSeconds}s.`,
        { ...where, errors: await logTail(metroLog) },
      );
    }
  }
  return {
    verdict: "launched",
    root,
    ...where,
    appId: built.appId,
    appPid,
    build: { action: "built", reason: "this stack builds on every launch" },
    ...(metro && { metro: { pid: metro.pid, port } }),
    logStream: { pid: capture.pid },
    ...done(),
  };
}
