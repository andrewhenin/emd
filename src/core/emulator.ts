import { dirname, join } from "node:path";
import { type LoggedProcess, startLogged } from "./process.js";
import { runTool } from "./tool.js";

// Android emulators, one per worktree: the base AVD runs read-only on a port
// EMD reserves, so several worktrees share one AVD and none writes to it
// (#254). The port is the owned resource (decision 0006).

// An SDK tool from ANDROID_HOME (or ANDROID_SDK_ROOT), else from PATH.
export function sdkTool(name: "adb" | "emulator"): string {
  const home = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  const file = process.platform === "win32" ? `${name}.exe` : name;
  if (!home) return file;
  return join(home, name === "adb" ? "platform-tools" : "emulator", file);
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

// `emulator -list-avds` prints one AVD name a line, after any INFO lines.
export const parseAvds = (stdout: string): string[] =>
  stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^(INFO|WARNING|ERROR)\b/.test(line));

// The AVD `wanted` names, else the first one listed.
export const pickAvd = (avds: string[], wanted?: string): string | undefined =>
  wanted === undefined ? avds[0] : avds.find((avd) => avd === wanted);

// `adb devices`: serial and state, one a line after the header.
export const parseAdbDevices = (
  stdout: string,
): { serial: string; state: string }[] =>
  stdout
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts): parts is [string, string] => parts.length >= 2)
    .map(([serial, state]) => ({ serial, state }));

// Emulator console ports are even, from 5554 to 5682; adb uses port + 1.
export function pickEmulatorPort(taken: Set<string>): string {
  for (let port = 5554; port <= 5682; port += 2) {
    if (!taken.has(String(port))) return String(port);
  }
  throw new Error("No free emulator port between 5554 and 5682.");
}

export const serialOf = (port: string): string => `emulator-${port}`;

// The console ports of the emulators adb lists, EMD's or not.
export const emulatorPorts = (devices: { serial: string }[]): string[] =>
  devices.flatMap(({ serial }) => serial.match(/^emulator-(\d+)$/)?.[1] ?? []);

const adb = (serial: string, args: string[], seconds: number) =>
  runTool(
    `adb ${args.join(" ")}`,
    sdkTool("adb"),
    ["-s", serial, ...args],
    seconds,
  );

// The AVD an emulator runs: `adb emu avd name` prints it, then OK.
export async function avdName(serial: string): Promise<string> {
  const { stdout } = await adb(serial, ["emu", "avd", "name"], 30);
  return stdout.split("\n")[0]?.trim() || serial;
}

export async function installApk(serial: string, apk: string): Promise<void> {
  await adb(serial, ["install", "-r", apk], 300);
}

// `cmd package resolve-activity --brief` prints the activity last, as
// package/class.
export const parseActivity = (stdout: string): string | undefined =>
  stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[\w.]+\/[\w.$]+$/.test(line))
    .at(-1);

// Stops the app if it runs, starts its launcher activity, waits until it shows
// and returns its pid.
export async function startApp(serial: string, appId: string): Promise<number> {
  await adb(serial, ["shell", "am", "force-stop", appId], 30);
  const resolved = await adb(
    serial,
    [
      "shell",
      "cmd",
      "package",
      "resolve-activity",
      "--brief",
      "-c",
      "android.intent.category.LAUNCHER",
      appId,
    ],
    30,
  );
  const activity = parseActivity(resolved.stdout);
  if (!activity) throw new Error(`${appId} has no launcher activity.`);
  // am prints an error and still exits 0 on some Android versions.
  const { stdout } = await adb(
    serial,
    ["shell", "am", "start", "-W", "-n", activity],
    120,
  );
  if (/^Error/m.test(stdout)) throw new Error(stdout.trim());
  const pid = await adb(serial, ["shell", "pidof", appId], 30).then(
    (result) => Number(result.stdout.trim().split(/\s+/)[0]),
    () => Number.NaN,
  );
  if (!(pid > 0)) throw new Error(`${appId} is not running after the start.`);
  return pid;
}

export async function listAvds(): Promise<string[]> {
  const { stdout } = await runTool(
    "emulator -list-avds",
    sdkTool("emulator"),
    ["-list-avds"],
    30,
  );
  return parseAvds(stdout);
}

export async function adbDevices(): Promise<
  { serial: string; state: string }[]
> {
  const { stdout } = await runTool(
    "adb devices",
    sdkTool("adb"),
    ["devices"],
    30,
  );
  return parseAdbDevices(stdout);
}

// Starts `avd` read-only on `port`, with no window. Its output goes to logPath.
export function startEmulator(
  avd: string,
  port: string,
  logPath: string,
): LoggedProcess {
  return startLogged(
    [
      quote(sdkTool("emulator")),
      `-avd ${quote(avd)}`,
      "-read-only",
      `-port ${port}`,
      // Software rendering: with no window, a host GPU may be missing (CI).
      "-no-window -gpu swiftshader_indirect -no-audio -no-boot-anim -no-snapshot-save",
    ].join(" "),
    { cwd: process.cwd(), logPath },
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Resolves when Android reports the boot complete; throws after `seconds`.
export async function untilBooted(
  serial: string,
  seconds: number,
): Promise<void> {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const done = await runTool(
      "adb getprop",
      sdkTool("adb"),
      ["-s", serial, "shell", "getprop", "sys.boot_completed"],
      20,
    ).then(
      ({ stdout }) => stdout.trim() === "1",
      () => false,
    );
    if (done) return;
    await sleep(2000);
  }
  throw new Error(`${serial} did not finish booting in ${seconds}s.`);
}

// Stops the emulator on `port`. One that is not running counts as stopped;
// any other failure throws, so the port stays owned until a retry works.
export async function stopEmulator(
  port: string,
  expectedAvd?: string,
): Promise<boolean> {
  const serial = serialOf(port);
  if (!(await adbDevices()).some((d) => d.serial === serial)) return true;
  if (
    expectedAvd !== undefined &&
    (!expectedAvd || (await avdName(serial)) !== expectedAvd)
  )
    return false;
  await runTool(
    "adb emu kill",
    sdkTool("adb"),
    ["-s", serial, "emu", "kill"],
    30,
  );
  return true;
}

// The CPU ABI the emulator runs, such as x86_64 or arm64-v8a.
export async function deviceAbi(serial: string): Promise<string> {
  const { stdout } = await adb(
    serial,
    ["shell", "getprop", "ro.product.cpu.abi"],
    30,
  );
  return stdout.trim();
}

// Makes `port` on the emulator reach `port` on this machine, so the app finds
// its dev server at localhost.
export async function reversePort(serial: string, port: number): Promise<void> {
  await adb(serial, ["reverse", `tcp:${port}`, `tcp:${port}`], 30);
}

// Streams the app's tagged lines to logPath. The buffer is cleared first, so
// the file holds only this run: the emulator keeps earlier runs' lines while it
// runs. logcat's -e keeps only messages that match, so the file stays small.
export async function startLogcat(
  serial: string,
  logPath: string,
): Promise<LoggedProcess> {
  await adb(serial, ["logcat", "-c"], 30);
  return startLogged(
    `${quote(sdkTool("adb"))} -s ${serial} logcat -v epoch -e EMD:`,
    { cwd: dirname(logPath), logPath },
  );
}

// A PNG of the screen at `path`.
export async function screenshot(serial: string, path: string): Promise<void> {
  const remote = "/data/local/tmp/emd-screenshot.png";
  await adb(serial, ["shell", "screencap", "-p", remote], 60);
  await adb(serial, ["pull", remote, path], 60);
}
