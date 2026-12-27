import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Platform } from "./adapter.js";
import { checkBase } from "./base.js";
import {
  dropped,
  type Expected,
  type LogSpec,
  readRecord,
  writeRecord,
} from "./checkrecord.js";
import {
  detectEnvironment,
  readScreen,
  type ScreenRead,
} from "./device/backend.js";
import { type ElementSpec, hasElement } from "./device/screen.js";
import { screenshot as emulatorScreenshot } from "./emulator.js";
import { recordCheck, evidence as writeEvidence } from "./evidence.js";
import { backendsFor, swipe, type TapOptions, tap, typeText } from "./input.js";
import { firstLine } from "./log.js";
import {
  allLines,
  type LogsOptions,
  type TaggedLine,
  tagPattern,
} from "./logs.js";
import { worktreeKey } from "./owned.js";
import type {
  CheckResult,
  EvidenceResult,
  InputResult,
  LogsResult,
} from "./result.js";
import { type RunRef, resolveRun } from "./run.js";
import { runTool } from "./tool.js";

export type CheckOptions = RunRef & {
  logs?: LogSpec[];
  elements?: ElementSpec[];
  // The moment this check covers, and its label in the evidence bundle. Its
  // first expectations are recorded, and a later check under the name must
  // keep them (decision 0010). Never part of the count.
  name?: string;
  // The agent's own reading of the screenshot. Second opinion only.
  agentReading?: "pass" | "fail";
  // Taps, typing and swipes to run, in order, before the read (#207).
  actions?: CheckAction[];
  // Base-commit ref or "auto" (#272), or an already-launched base job ID.
  base?: string;
  baseJobId?: string;
};

type CheckAction =
  | { tap: Omit<TapOptions, "jobId"> }
  | { type: string }
  | { swipe: string };

const maxActions = 10;

// One action through the same code as the tap, type and swipe tools.
function runAction(action: CheckAction, ref: RunRef): Promise<InputResult> {
  if ("tap" in action) return tap({ ...ref, ...action.tap });
  if ("type" in action) return typeText({ ...ref, text: action.type });
  return swipe({ ...ref, direction: action.swipe });
}

// What the check reads. The real ones read the simulator; tests pass their own.
export type Deps = {
  logs: (options: Omit<LogsOptions, "limit">) => Promise<LogsResult>;
  screen: (device: string, platform: Platform) => Promise<ScreenRead>;
  // Undefined when the screenshot was saved, otherwise why not, in one line.
  screenshot: (
    device: string,
    path: string,
    platform: Platform,
  ) => Promise<string | undefined>;
  // How long a check reads again before it fails (#140).
  recheckSeconds: number;
  // How long a check still reads the log after every expected element showed
  // (#247). A line the app wrote with that change can reach the log later.
  logGraceSeconds: number;
  // Writes the run's evidence folder (#207).
  evidence: (ref: RunRef) => Promise<EvidenceResult>;
  act: (action: CheckAction, ref: RunRef) => Promise<InputResult>;
};

const realDeps: Deps = {
  // Measured by the result's `waited` in the e2e log. A tap through AXe
  // returns at once, and in 2 of 2 e2e runs the check after it waited 5 s.
  recheckSeconds: 10,
  // In e2e run 45103213436 a line reached the log more than 2.5 s after the
  // app wrote it, while the screen already showed the change.
  logGraceSeconds: 5,
  logs: allLines,
  evidence: (ref) => writeEvidence(ref),
  act: runAction,
  screen: async (device, platform) =>
    readScreen(device, await detectEnvironment(), backendsFor(platform)),
  screenshot: async (device, path, platform) => {
    mkdirSync(dirname(path), { recursive: true });
    if (platform === "android") {
      return emulatorScreenshot(device, path).then(
        () => undefined,
        (error: unknown) => `adb screencap: ${firstLine(error)}`,
      );
    }
    const shoot = (extra: string[]) =>
      runTool(
        "simctl screenshot",
        "xcrun",
        ["simctl", "io", device, "screenshot", ...extra, path],
        60,
      );
    const attempt = (extra: string[]) =>
      shoot(extra).then(
        () => undefined,
        (error: unknown) => String(error),
      );
    const first = await attempt([]);
    // Xcode 27 simulators have two displays and simctl asks which one.
    // The one it names "(primary)" shows the app (#142).
    const display = first === undefined ? undefined : primaryDisplay(first);
    const error =
      display === undefined ? first : await attempt([`--display=${display}`]);
    return error === undefined ? undefined : lastLine(error);
  },
};

// From simctl's "Specify one with --display" list, the display named
// "(primary)", not "(primary-1)".
export const primaryDisplay = (message: string): string | undefined =>
  /--display=(\d+)\s.*\(primary\)/m.exec(message)?.[1];

const lastLine = (error: string): string =>
  `simctl screenshot: ${error.trim().split("\n").at(-1)?.trim() ?? ""}`;

const defaultRetryLimit = 3;
const maxRetryLimit = 10;
const maxSpecs = 20;
const maxText = 200;
const maxName = 40;

// 3 unless a human sets EMD_RETRY_LIMIT; never an agent input.
function retryLimit(): number {
  const wanted = Number(process.env.EMD_RETRY_LIMIT);
  return Number.isInteger(wanted) && wanted >= 1 && wanted <= maxRetryLimit
    ? wanted
    : defaultRetryLimit;
}

// Independent pass or fail from machine-checkable signals: the tagged log
// events the run wrote and the elements on the simulator's screen. It counts
// failed checks per worktree, so fix-and-retry stops at the retry limit.
export async function check(
  options: CheckOptions,
  report: (step: string) => void = () => {},
  deps: Deps = realDeps,
  raw = false,
): Promise<CheckResult> {
  const error = (reason: string): CheckResult => ({ verdict: "error", reason });
  const logSpecs = options.logs ?? [];
  const elementSpecs = options.elements ?? [];

  if (logSpecs.length + elementSpecs.length === 0) {
    return error("Give at least one expectation: logs or elements.");
  }
  if (logSpecs.length > maxSpecs || elementSpecs.length > maxSpecs) {
    return error(`At most ${maxSpecs} expectations of each kind.`);
  }
  if ((options.actions?.length ?? 0) > maxActions) {
    return error(`At most ${maxActions} actions.`);
  }
  for (const spec of logSpecs) {
    if (!tagPattern.test(spec.tag) || (spec.message?.length ?? 0) > maxText) {
      return error(
        `A log expectation needs a tag (letters, digits, dot, dash, underscore) and a message of at most ${maxText} characters.`,
      );
    }
  }
  for (const spec of elementSpecs) {
    const lengths = [spec.id?.length ?? 0, spec.text?.length ?? 0];
    if (
      (spec.id === undefined && spec.text === undefined) ||
      lengths.some((n) => n > maxText)
    ) {
      return error(
        `An element expectation needs an id or a text, each at most ${maxText} characters.`,
      );
    }
  }
  // Any other character is stored as a dash, so an agent's first name works.
  const name =
    (options.name ?? "").replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, maxName) ||
    "default";
  const limit = retryLimit();

  if (!raw && options.base && options.baseJobId) {
    return error("Give either base or baseJobId, not both.");
  }

  const resolved = resolveRun(options);
  if ("reason" in resolved) return error(resolved.reason);
  const { device, root, logDir, platform } = resolved.run;

  if (!raw && options.baseJobId) {
    const baseRun = resolveRun({ jobId: options.baseJobId });
    if ("reason" in baseRun) return error(`Base job: ${baseRun.reason}`);
    const live = elementSpecs.length > 0 || (options.actions?.length ?? 0) > 0;
    if (baseRun.run.device === device && live) {
      return error("Base and change jobs share one device; use base instead.");
    }
  }

  // Failed checks count per worktree, across relaunches, because a fix
  // usually means launching again.
  const key = worktreeKey(root);
  const record = readRecord(key);
  const before = record.failures;
  if (!raw && before >= limit) {
    return {
      verdict: "stopped",
      attempt: before,
      retryLimit: limit,
      reason: `${before} failed checks already. Stop retrying and report what is still missing. Only a person can start over (emd check reset).`,
    };
  }

  // A name's first expectations are its bar: a later check under the name
  // can add to them but not drop or change one (decision 0010).
  const expected: Expected = { logs: logSpecs, elements: elementSpecs };
  const first = record.names[name]?.expected;
  const missing = !raw && first ? dropped(first, expected) : [];
  if (missing.length > 0) {
    return error(
      `Check "${name}" first expected: ${missing.join("; ")}. Keep each of these unchanged; you can add more. For a different moment, use a new name. Only a person can clear this (emd check reset).`,
    );
  }

  // Seconds each step took, like launch's phases. A step that runs again
  // adds up.
  const phases: Record<string, number> = {};
  const timed = async <T>(name: string, step: () => Promise<T>): Promise<T> => {
    const at = Date.now();
    try {
      return await step();
    } finally {
      phases[name] =
        Math.round(((phases[name] ?? 0) * 1000 + Date.now() - at) / 100) / 10;
    }
  };

  // The actions run first, in order. A failed one stops the rest and the
  // read: the check could not run, so it does not count.
  const actions: InputResult[] = [];
  for (const [i, action] of (options.actions ?? []).entries()) {
    const done = await timed("actions", () =>
      deps.act(action, { jobId: options.jobId }),
    );
    actions.push(done);
    if (done.verdict === "failed") {
      return {
        verdict: "error",
        reason: `Action ${i + 1} (${Object.keys(action)[0]}) failed: ${done.reason ?? "no reason given"}. Nothing was read.`,
        actions,
        phases,
      };
    }
  }

  const byTag = new Map<string, TaggedLine[]>();
  const readLogs = async (): Promise<string | undefined> => {
    for (const tag of new Set(logSpecs.map((spec) => spec.tag))) {
      const got = await deps.logs({ jobId: options.jobId, tag });
      if (got.verdict !== "ok") return got.reason ?? "Could not read the logs.";
      byTag.set(tag, got.lines ?? []);
    }
  };
  let screen: ScreenRead | undefined;
  const readTheScreen = async (): Promise<string | undefined> => {
    try {
      screen = await deps.screen(device, platform);
    } catch (failure) {
      return `Could not read the screen: ${firstLine(failure)}`;
    }
  };
  const judge = () => {
    const logs = logSpecs.map((spec) => ({
      tag: spec.tag,
      ...(spec.message === undefined ? {} : { message: spec.message }),
      found: (byTag.get(spec.tag) ?? []).some(
        (line) =>
          spec.message === undefined || line.message.includes(spec.message),
      ),
    }));
    const elements = elementSpecs.map((spec) => ({
      ...(spec.id === undefined ? {} : { id: spec.id }),
      ...(spec.text === undefined ? {} : { text: spec.text }),
      found: hasElement(screen?.nodes ?? [], spec),
    }));
    return { logs, elements };
  };

  // Read, then read again what is still missing until the limit, so a check
  // run a moment after an action doesn't fail on a line still on its way.
  const started = Date.now();
  let deadline = started + deps.recheckSeconds * 1000;
  let shown = false;
  let logResults: ReturnType<typeof judge>["logs"] = [];
  let elementResults: ReturnType<typeof judge>["elements"] = [];
  for (let first = true; ; first = false) {
    const logsMissing = first || logResults.some((r) => !r.found);
    const screenMissing = first || elementResults.some((r) => !r.found);
    if (logSpecs.length > 0 && logsMissing) {
      report(first ? "reading the logs" : "reading the logs again");
      const failure = await timed("logs", readLogs);
      if (failure) return error(failure);
    }
    if (elementSpecs.length > 0 && screenMissing) {
      report(first ? "reading the screen" : "reading the screen again");
      const failure = await timed("screen", readTheScreen);
      if (failure) return error(failure);
    }
    ({ logs: logResults, elements: elementResults } = judge());
    if (
      !shown &&
      elementSpecs.length > 0 &&
      elementResults.every((r) => r.found)
    ) {
      shown = true;
      deadline = Math.max(deadline, Date.now() + deps.logGraceSeconds * 1000);
    }
    const missing = [...logResults, ...elementResults].some((r) => !r.found);
    if (!missing || Date.now() >= deadline) break;
    await timed(
      "wait",
      () => new Promise((resolve) => setTimeout(resolve, 1000)),
    );
  }
  const waited = Math.round((Date.now() - started) / 1000);
  const nodes = screen?.nodes ?? [];
  const passed = [...logResults, ...elementResults].every((r) => r.found);
  if (raw) return { verdict: passed ? "passed" : "failed" };

  report("taking a screenshot");
  const stamp = Date.now();
  const shotPath = join(logDir, `check-${stamp}.png`);
  const shotError = await timed("screenshot", () =>
    deps.screenshot(device, shotPath, platform),
  );
  const shot = shotError === undefined ? shotPath : undefined;
  // What the screen reader got, next to the screenshot, for when they disagree.
  if (screen) {
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, `screen-${stamp}.json`), JSON.stringify(nodes));
  }
  const reading = options.agentReading;
  const secondOpinion = {
    ...(shot ? { screenshot: shot } : { screenshotError: shotError }),
    ...(reading
      ? { agent: reading, agrees: (reading === "pass") === passed }
      : {}),
  };
  const evidence = {
    ...(actions.length > 0 ? { actions } : {}),
    ...(waited > 0 ? { waited } : {}),
    logs: logResults.length > 0 ? logResults : undefined,
    elements: elementResults.length > 0 ? elementResults : undefined,
    // Which backend read the screen, and any it passed over (decision 0004).
    backend: screen?.backend,
    fellBack: screen?.fellBack,
    secondOpinion,
  };

  // Only a check that read something is a check that ran. It sets the count
  // (a pass starts it over) and the name's last verdict. Then it rewrites the
  // run's evidence folder, so the agent needs no evidence call (#207). A
  // folder that can't be written leaves the result as it was.
  const ran = async (result: CheckResult): Promise<CheckResult> => {
    recordCheck(logDir, name, result);
    writeRecord(key, {
      failures: result.verdict === "passed" ? 0 : before + 1,
      names: {
        ...record.names,
        [name]: { expected: first ?? expected, last: result.verdict },
      },
    });
    const written = await timed("evidence", () =>
      deps.evidence({ jobId: options.jobId }).catch(() => undefined),
    );
    if (written?.verdict !== "written") return { ...result, phases };
    return {
      ...result,
      evidenceDir: written.dir,
      ...(written.notPassed && { notPassed: written.notPassed }),
      phases,
    };
  };

  let base: CheckResult["base"];
  if (passed && (options.base || options.baseJobId)) {
    const evalJob = (jobId: string) =>
      check(
        { ...options, jobId, base: undefined, baseJobId: undefined },
        (s) => report(`base: ${s}`),
        deps,
        true,
      );
    const got = await timed("base", () =>
      checkBase(
        { jobId: options.jobId, root, logDir, platform },
        options,
        report,
        evalJob,
      ),
    );
    if ("error" in got) return error(got.error);
    base = got;
    if (base.verdict === "error" || base.verdict === "not_comparable") {
      const tag = base.commit ? ` (${base.commit})` : "";
      const head =
        base.verdict === "not_comparable"
          ? `Base${tag} is not comparable`
          : `Could not check base${tag}`;
      return {
        verdict: "error",
        reason: `${head}: ${base.reason ?? "unknown error"}`,
        ...evidence,
        base,
        phases,
      };
    }
  }

  const unproven = base?.verdict === "passed";
  if (passed && !unproven) {
    return ran({ verdict: "passed", ...evidence, ...(base && { base }) });
  }
  const failures = before + 1;
  const stopped = failures >= limit;
  const tag = base?.commit ? ` (${base.commit})` : "";
  return ran({
    verdict: stopped ? "stopped" : unproven ? "unproven" : "failed",
    attempt: failures,
    retryLimit: limit,
    reason: stopped
      ? `${failures} failed checks. Stop retrying and report what is missing.`
      : unproven
        ? `Passed on both base${tag} and change, so this check proves nothing. Strengthen expectations or actions so they fail on base.`
        : `${failures} of ${limit} attempts used. Fix the cause and check again.`,
    ...evidence,
    ...(base && { base }),
  });
}
