import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import { resolveBaseCommit } from "../src/core/base.ts";
import {
  type CheckOptions,
  check,
  type Deps,
  primaryDisplay,
} from "../src/core/check.ts";
import { resetChecks } from "../src/core/checkrecord.ts";
import { readScreen, type ScreenRead } from "../src/core/device/backend.ts";
import type { UiNode } from "../src/core/device/screen.ts";
import { evidence } from "../src/core/evidence.ts";
import type { LogsResult } from "../src/core/result.ts";
import { cli, launchedJob, makeDir } from "./helpers.ts";

// The attempt counter, verdicts and validation, with real job and count files
// in a temp state dir. What the check reads (logs, screen, screenshot) is
// passed in by small functions; the real readers run in test/e2e.
let state: string;
beforeEach(() => {
  state = makeDir();
  process.env.EMD_STATE_DIR = state;
  delete process.env.EMD_RETRY_LIMIT;
});

const launched = (root?: string) => launchedJob(state, root);

type Screen = { logs?: Record<string, string[]>; nodes?: UiNode[] };
type Calls = {
  logs: number;
  screen: number;
  screenshot: number;
  // Each action and each screen read, in the order they ran.
  order: string[];
};

function readers(screen: Screen = {}, overrides: Partial<Deps> = {}) {
  const calls: Calls = { logs: 0, screen: 0, screenshot: 0, order: [] };
  const deps: Deps = {
    recheckSeconds: 0,
    logGraceSeconds: 0,
    logs: async ({ tag }): Promise<LogsResult> => {
      calls.logs++;
      const messages = screen.logs?.[tag ?? ""] ?? [];
      return {
        verdict: "ok",
        lines: messages.map((message) => ({
          time: "2026-10-24T18:00:00.000Z",
          tag: tag ?? "",
          message,
        })),
        total: messages.length,
      };
    },
    screen: async (): Promise<ScreenRead> => {
      calls.screen++;
      calls.order.push("read");
      return { nodes: screen.nodes ?? [], backend: "axe" };
    },
    screenshot: async (_device, path) => {
      calls.screenshot++;
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "png");
      return undefined;
    },
    act: async (action) => {
      calls.order.push(Object.keys(action)[0] ?? "");
      return { verdict: "ok", backend: "axe" };
    },
    // The bundle reads no log, so the read counts stay the check's own.
    evidence: (ref) =>
      evidence(ref, { logs: async () => ({ verdict: "ok", lines: [] }) }),
    ...overrides,
  };
  return { deps, calls };
}

const tapped: Screen = {
  logs: { smoke: ["tapped"] },
  nodes: [
    { id: "smoke-label", texts: ["Tapped"] },
    { id: "smoke-button", texts: ["Tap me"] },
  ],
};

const expectTapped = {
  logs: [{ tag: "smoke", message: "tapped" }],
  elements: [{ id: "smoke-button" }, { text: "Tapped" }],
};

const run = (opts: CheckOptions, deps: Deps) => check(opts, () => {}, deps);

test("passes when every log event and element is found", async () => {
  const jobId = await launched();
  const { deps } = readers(tapped);
  const result = await run({ jobId, ...expectTapped }, deps);
  expect(result).toMatchObject({
    verdict: "passed",
    logs: [{ tag: "smoke", message: "tapped", found: true }],
    elements: [
      { id: "smoke-button", found: true },
      { text: "Tapped", found: true },
    ],
  });
  expect(result.attempt).toBeUndefined();
  const shot = result.secondOpinion?.screenshot ?? "";
  expect(shot).toMatch(/check-\d+\.png$/);
  expect(existsSync(shot)).toBe(true);
  const screen = shot.replace(/check-(\d+)\.png$/, "screen-$1.json");
  expect(JSON.parse(readFileSync(screen, "utf8"))).toEqual(tapped.nodes);
});

// #140: a line that reaches the capture after the first read still counts.
test("reads again what is missing until the limit, and says how long", async () => {
  const jobId = await launched();
  let reads = 0;
  const late = readers(
    {},
    {
      recheckSeconds: 3,
      logs: async ({ tag }) => {
        reads++;
        const lines =
          reads < 2
            ? []
            : [
                {
                  time: "2026-10-24T18:00:00.000Z",
                  tag: tag ?? "",
                  message: "tapped",
                },
              ];
        return { verdict: "ok", lines, total: lines.length };
      },
    },
  );
  const result = await run(
    { jobId, logs: [{ tag: "smoke", message: "tapped" }] },
    late.deps,
  );
  expect(result).toMatchObject({ verdict: "passed", waited: 1 });
  expect(reads).toBe(2);
  expect(late.calls.screen).toBe(0);
});

// #247: the screen shows the change before its log line reaches the capture.
// The line shows on the 4th log read. With no grace, the 1 s window gives 2
// reads, or 3 when the 1 s wait ends at 999 ms by Date.now(). With 3 s of
// grace, the 4th read comes at about 3 s.
test.each([
  [3, "passed"],
  [0, "failed"],
])(
  "with %i s of log grace after the screen matched, a late line gives %s",
  async (logGraceSeconds, verdict) => {
    const jobId = await launched();
    let reads = 0;
    const late = readers(tapped, {
      recheckSeconds: 1,
      logGraceSeconds,
      logs: async ({ tag }) => {
        reads++;
        const lines =
          reads < 4
            ? []
            : [
                {
                  time: "2026-10-24T18:00:00.000Z",
                  tag: tag ?? "",
                  message: "tapped",
                },
              ];
        return { verdict: "ok", lines, total: lines.length };
      },
    });
    const result = await run(
      {
        jobId,
        logs: [{ tag: "smoke", message: "tapped" }],
        elements: [{ id: "smoke-button" }],
      },
      late.deps,
    );
    expect(result.verdict).toBe(verdict);
  },
);

test("fails after the limit, as one attempt", async () => {
  const jobId = await launched();
  const { deps, calls } = readers(tapped, { recheckSeconds: 2 });
  const result = await run({ jobId, elements: [{ text: "Nope" }] }, deps);
  expect(result).toMatchObject({ verdict: "failed", attempt: 1 });
  expect(result.waited).toBeGreaterThanOrEqual(2);
  expect(calls.screen).toBeGreaterThanOrEqual(2);
  expect(calls.logs).toBe(0);
});

test("a check that expects no element reads no screen and writes no screen file", async () => {
  const jobId = await launched();
  const result = await run(
    { jobId, logs: [{ tag: "smoke", message: "tapped" }] },
    readers(tapped).deps,
  );
  const shot = result.secondOpinion?.screenshot ?? "";
  expect(existsSync(shot.replace(/check-(\d+)\.png$/, "screen-$1.json"))).toBe(
    false,
  );
});

test("a result names the backend that read the screen, and any it passed over", async () => {
  const jobId = await launched();
  const first = await run(
    { jobId, elements: [{ id: "smoke-button" }] },
    readers(tapped).deps,
  );
  expect(first.backend).toBe("axe");
  expect(first.fellBack).toBeUndefined();

  const fallback = readers(tapped, {
    screen: async () => ({
      nodes: tapped.nodes ?? [],
      backend: "maestro",
      fellBack: [{ backend: "axe", reason: "axe is not installed" }],
    }),
  });
  const second = await run(
    { jobId, elements: [{ id: "smoke-button" }] },
    fallback.deps,
  );
  expect(second).toMatchObject({
    verdict: "passed",
    backend: "maestro",
    fellBack: [{ backend: "axe", reason: "axe is not installed" }],
  });

  // A failing check names its backend too.
  const failing = await run(
    { jobId, elements: [{ text: "Nope" }], name: "missing" },
    fallback.deps,
  );
  expect(failing).toMatchObject({ verdict: "failed", backend: "maestro" });
});

test("a check on logs alone reads no screen and names no backend", async () => {
  const jobId = await launched();
  const { deps, calls } = readers(tapped);
  const result = await run({ jobId, logs: [{ tag: "smoke" }] }, deps);
  expect(result.verdict).toBe("passed");
  expect(result.backend).toBeUndefined();
  expect(calls.screen).toBe(0);
});

test("fails, and says which expectation, when a log event is missing", async () => {
  const jobId = await launched();
  const { deps } = readers({ ...tapped, logs: { smoke: ["something else"] } });
  const result = await run({ jobId, ...expectTapped }, deps);
  expect(result).toMatchObject({
    verdict: "failed",
    attempt: 1,
    retryLimit: 3,
    logs: [{ tag: "smoke", message: "tapped", found: false }],
  });
  expect(result.elements?.every((e) => e.found)).toBe(true);
  expect(result.reason).toContain("1 of 3");
});

test("fails when an element is missing, and needs id and text on one node", async () => {
  const jobId = await launched();
  const { deps } = readers(tapped);
  const missing = await run({ jobId, elements: [{ text: "Nope" }] }, deps);
  expect(missing).toMatchObject({
    verdict: "failed",
    elements: [{ text: "Nope", found: false }],
  });
  const other = await run(
    {
      jobId,
      elements: [{ id: "smoke-button", text: "Tapped" }],
      name: "one-node",
    },
    deps,
  );
  expect(other.verdict).toBe("failed");
});

test("finds an expected log line older than the last 500 of its tag", async () => {
  const jobId = await launched();
  const render = ["mounted", ...Array.from({ length: 599 }, (_, i) => `r${i}`)];
  const { deps } = readers({ logs: { render } });
  const result = await run(
    { jobId, logs: [{ tag: "render", message: "mounted" }] },
    deps,
  );
  expect(result).toMatchObject({
    verdict: "passed",
    logs: [{ tag: "render", message: "mounted", found: true }],
  });
});

test("a log expectation without a message matches any line with the tag", async () => {
  const jobId = await launched();
  const { deps } = readers(tapped);
  expect((await run({ jobId, logs: [{ tag: "smoke" }] }, deps)).verdict).toBe(
    "passed",
  );
  expect(
    (await run({ jobId, logs: [{ tag: "nav" }], name: "nav" }, deps)).verdict,
  ).toBe("failed");
});

test("stops at the retry limit and then refuses to run", async () => {
  process.env.EMD_RETRY_LIMIT = "2";
  const jobId = await launched();
  const { deps, calls } = readers({});
  const options = { jobId, elements: [{ text: "Nope" }] };
  expect(await run(options, deps)).toMatchObject({
    verdict: "failed",
    attempt: 1,
  });
  expect(await run(options, deps)).toMatchObject({
    verdict: "stopped",
    attempt: 2,
    elements: [{ found: false }],
  });
  const ran = calls.screen;
  const third = await run(options, deps);
  expect(third).toMatchObject({ verdict: "stopped", attempt: 2 });
  expect(third.reason).toContain("Stop retrying");
  expect(calls.screen).toBe(ran);
});

test("a pass starts the count over", async () => {
  const jobId = await launched();
  const failing = readers({});
  const passing = readers(tapped);
  const options = { jobId, elements: [{ id: "smoke-button" }] };
  expect((await run(options, failing.deps)).attempt).toBe(1);
  expect((await run(options, passing.deps)).verdict).toBe("passed");
  expect((await run(options, failing.deps)).attempt).toBe(1);
});

test("the agent cannot start a stopped count over", async () => {
  const jobId = await launched();
  const { deps } = readers({});
  const options = { jobId, elements: [{ text: "Nope" }] };
  expect((await run(options, deps)).attempt).toBe(1);
  expect((await run(options, deps)).attempt).toBe(2);
  expect((await run(options, deps)).verdict).toBe("stopped");
  // Neither a stray reset or name, nor a new limit in the input, changes it.
  const sneaky = { ...options, reset: true, name: "fresh", retryLimit: 10 };
  expect(await run(sneaky as CheckOptions, deps)).toMatchObject({
    verdict: "stopped",
    attempt: 3,
  });
});

test("a check name is stored with a dash for each other character, at most 40 long", async () => {
  const jobId = await launched();
  const { deps } = readers(tapped);
  for (const name of ["my first check!", "x".repeat(50), ""]) {
    await run({ jobId, ...expectTapped, name }, deps);
  }
  const names = readFileSync(join(state, "runs", jobId, "checks.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).name);
  expect(names).toEqual(["my-first-check-", "x".repeat(40), "default"]);
});

test("checks with different names still share one count", async () => {
  process.env.EMD_RETRY_LIMIT = "2";
  const jobId = await launched();
  const { deps } = readers({});
  const options = { jobId, elements: [{ text: "Nope" }] };
  expect((await run({ ...options, name: "a" }, deps)).attempt).toBe(1);
  expect(await run({ ...options, name: "b" }, deps)).toMatchObject({
    verdict: "stopped",
    attempt: 2,
  });
});

test("a person's reset clears the count; the CLI refuses without a terminal", async () => {
  const jobId = await launched();
  const { deps } = readers({});
  const options = { jobId, elements: [{ text: "Nope" }] };
  await run(options, deps);
  await run(options, deps);
  expect((await run(options, deps)).verdict).toBe("stopped");
  const refused = cli("check", "reset", "/work/app");
  expect(refused.status).toBe(2);
  expect(refused.stderr).toContain("terminal");
  expect((await run(options, deps)).verdict).toBe("stopped");
  resetChecks("/work/app");
  expect((await run(options, deps)).attempt).toBe(1);
});

test("a later check under a name must keep its first expectations", async () => {
  const jobId = await launched();
  const { deps, calls } = readers({});
  expect((await run({ jobId, ...expectTapped }, deps)).verdict).toBe("failed");
  const reads = calls.logs + calls.screen;
  const dropped = await run(
    { jobId, logs: expectTapped.logs, elements: [{ id: "smoke-button" }] },
    deps,
  );
  expect(dropped.verdict).toBe("error");
  expect(dropped.reason).toContain('element text "Tapped"');
  expect(dropped.reason).toContain("emd check reset");
  const changed = await run(
    { ...expectTapped, jobId, logs: [{ tag: "smoke" }] },
    deps,
  );
  expect(changed.reason).toContain('log smoke "tapped"');
  // Refused checks read nothing and use no attempt.
  expect(calls.logs + calls.screen).toBe(reads);
  const added = await run(
    {
      ...expectTapped,
      jobId,
      elements: [...expectTapped.elements, { id: "x" }],
    },
    deps,
  );
  expect(added).toMatchObject({ verdict: "failed", attempt: 2 });
});

test("a pass keeps the first expectations; a new name or a reset starts fresh", async () => {
  const jobId = await launched("/work/app");
  const { deps } = readers(tapped);
  expect((await run({ jobId, ...expectTapped }, deps)).verdict).toBe("passed");
  const fewer = { jobId, elements: [{ text: "Tapped" }] };
  expect((await run(fewer, deps)).verdict).toBe("error");
  expect((await run({ ...fewer, name: "after-tap" }, deps)).verdict).toBe(
    "passed",
  );
  resetChecks("/work/app");
  expect((await run(fewer, deps)).verdict).toBe("passed");
});

test("EMD_RETRY_LIMIT, set by a person, changes the limit", async () => {
  process.env.EMD_RETRY_LIMIT = "1";
  const jobId = await launched();
  const result = await run(
    { jobId, elements: [{ text: "Nope" }] },
    readers({}).deps,
  );
  expect(result).toMatchObject({ verdict: "stopped", retryLimit: 1 });
});

test("the count follows the project across relaunches", async () => {
  process.env.EMD_RETRY_LIMIT = "2";
  const first = await launched("/work/app");
  const { deps } = readers({});
  const options = { elements: [{ text: "Nope" }] };
  expect((await run({ jobId: first, ...options }, deps)).attempt).toBe(1);
  const second = await launched("/work/app");
  expect(await run({ jobId: second, ...options }, deps)).toMatchObject({
    verdict: "stopped",
    attempt: 2,
  });
  const elsewhere = await launched("/work/other");
  expect((await run({ jobId: elsewhere, ...options }, deps)).attempt).toBe(1);
});

test("a screen that reads as empty on every backend is an error, not a missing element", async () => {
  const jobId = await launched();
  const options = { jobId, elements: [{ text: "Tapped" }] };
  const empty = { id: "axe" as const, readScreen: async () => [] };
  const { deps } = readers(tapped, {
    screen: (device) =>
      readScreen(device, { axe: "/bin/axe" }, [
        empty,
        { ...empty, id: "maestro" },
      ]),
  });
  const result = await run(options, deps);
  expect(result.verdict).toBe("error");
  expect(result.reason).toContain("returned an empty tree");
  expect(result.attempt).toBeUndefined();
  const next = await run(options, readers({ nodes: [] }).deps);
  expect(next).toMatchObject({ verdict: "failed", attempt: 1 });
});

test("a check that cannot run is an error and does not count", async () => {
  const jobId = await launched();
  const options = { jobId, elements: [{ text: "Nope" }] };
  const broken = readers(
    {},
    {
      screen: async () => {
        throw new Error("no backend could read the screen\nmore");
      },
    },
  );
  expect(await run(options, broken.deps)).toEqual({
    verdict: "error",
    reason:
      "Could not read the screen: Error: no backend could read the screen",
  });
  const noLogs = readers(
    {},
    {
      logs: async () => ({ verdict: "failed", reason: "No simulator." }),
    },
  );
  expect(await run({ jobId, logs: [{ tag: "smoke" }] }, noLogs.deps)).toEqual({
    verdict: "error",
    reason: "No simulator.",
  });
  expect((await run(options, readers({}).deps)).attempt).toBe(1);
});

test("the agent's reading is a second opinion and never changes the verdict", async () => {
  const jobId = await launched();
  const options = { jobId, elements: [{ id: "smoke-button" }] };
  const passing = readers(tapped).deps;
  const failing = readers({}).deps;

  const wrongPass = await run({ ...options, agentReading: "pass" }, failing);
  expect(wrongPass.verdict).toBe("failed");
  expect(wrongPass.secondOpinion).toMatchObject({
    agent: "pass",
    agrees: false,
  });

  const wrongFail = await run({ ...options, agentReading: "fail" }, passing);
  expect(wrongFail.verdict).toBe("passed");
  expect(wrongFail.secondOpinion).toMatchObject({
    agent: "fail",
    agrees: false,
  });

  const agrees = await run({ ...options, agentReading: "pass" }, passing);
  expect(agrees.secondOpinion).toMatchObject({ agent: "pass", agrees: true });
});

test("without a screenshot, the reading is kept and the result says why", async () => {
  const jobId = await launched();
  const why = "simctl screenshot: Timeout waiting for screen surfaces";
  const { deps } = readers(tapped, { screenshot: async () => why });
  const result = await run(
    { jobId, elements: [{ id: "smoke-button" }], agentReading: "pass" },
    deps,
  );
  expect(result.verdict).toBe("passed");
  expect(result.secondOpinion).toEqual({
    screenshotError: why,
    agent: "pass",
    agrees: true,
  });
});

test("on two displays, the screenshot uses the one simctl calls primary", () => {
  // simctl's error on Xcode 27.1 (run 42584799716).
  const asked = [
    "Cannot choose between 2 displays. Specify one with --display:",
    "    --display=3  LCD-1 (primary-1) 2007x2853",
    "    --display=1  LCD (primary) 1398x2034",
    "Invalid argument",
  ].join("\n");
  expect(primaryDisplay(asked)).toBe("1");
  expect(primaryDisplay("Invalid device: booted")).toBeUndefined();
});

test.each([
  ["no expectation", {}, /at least one expectation/],
  ["an element with neither id nor text", { elements: [{}] }, /id or a text/],
  ["a bad tag", { logs: [{ tag: 'a"b' }] }, /needs a tag/],
  [
    "a message that is too long",
    { logs: [{ tag: "a", message: "x".repeat(201) }] },
    /needs a tag/,
  ],
  [
    "too many expectations",
    { logs: Array.from({ length: 21 }, () => ({ tag: "a" })) },
    /At most 20/,
  ],
  [
    "an unknown job",
    { logs: [{ tag: "a" }], jobId: "deadbeef" },
    /No job with id/,
  ],
])("refuses %s before reading anything", async (_name, options, reason) => {
  const { deps, calls } = readers(tapped);
  const result = await check(options as CheckOptions, () => {}, deps);
  expect(result.verdict).toBe("error");
  expect(result.reason).toMatch(reason);
  expect(calls).toEqual({ logs: 0, screen: 0, screenshot: 0, order: [] });
});

test("actions run in order before the read, and the result gives each outcome", async () => {
  const jobId = await launched();
  const { deps, calls } = readers(tapped);
  const result = await run(
    {
      jobId,
      ...expectTapped,
      actions: [{ tap: { id: "field" } }, { type: "Ada" }, { swipe: "up" }],
    },
    deps,
  );
  expect(result.verdict).toBe("passed");
  expect(calls.order).toEqual(["tap", "type", "swipe", "read"]);
  expect(result.actions).toEqual([
    { verdict: "ok", backend: "axe" },
    { verdict: "ok", backend: "axe" },
    { verdict: "ok", backend: "axe" },
  ]);
});

test("a failed action stops the rest and the read, and the check does not count", async () => {
  const jobId = await launched();
  const { deps, calls } = readers(tapped, {
    act: async (action) => {
      calls.order.push(Object.keys(action)[0] ?? "");
      return "type" in action
        ? { verdict: "failed", reason: "no field has focus" }
        : { verdict: "ok", backend: "axe" };
    },
  });
  const result = await run(
    {
      jobId,
      ...expectTapped,
      actions: [{ tap: { id: "field" } }, { type: "Ada" }, { swipe: "up" }],
    },
    deps,
  );
  expect(result).toMatchObject({
    verdict: "error",
    reason: expect.stringMatching(
      /Action 2 \(type\) failed: no field has focus/,
    ),
  });
  expect(result.actions).toHaveLength(2);
  expect(calls.order).toEqual(["tap", "type"]);
  // Not an attempt: a later failed check is still the first.
  const missed = await run(
    { jobId, ...expectTapped },
    readers({ nodes: [] }).deps,
  );
  expect(missed).toMatchObject({ verdict: "failed", attempt: 1 });
});

test("more than 10 actions is an error, and none runs", async () => {
  const jobId = await launched();
  const { deps, calls } = readers(tapped);
  const result = await run(
    {
      jobId,
      ...expectTapped,
      actions: Array.from({ length: 11 }, () => ({ swipe: "up" })),
    },
    deps,
  );
  expect(result).toMatchObject({ verdict: "error" });
  expect(calls.order).toEqual([]);
});

test("a check says how long each step took, so a slow check shows where", async () => {
  const jobId = await launched();
  const slow = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const { deps } = readers(tapped, {
    act: async () => {
      await slow(300);
      return { verdict: "ok", backend: "axe" };
    },
  });
  const result = await run(
    { jobId, actions: [{ tap: { id: "smoke-button" } }], ...expectTapped },
    deps,
  );
  expect(Object.keys(result.phases ?? {}).sort()).toEqual([
    "actions",
    "evidence",
    "logs",
    "screen",
    "screenshot",
  ]);
  expect(result.phases?.actions).toBeGreaterThanOrEqual(0.3);
});

// #272: base-commit resolution, detached worktree with build reuse, and cleanup.
test("base: auto checks out base commit with build reuse and marks unproven", async () => {
  expect(await resolveBaseCommit(makeDir())).toMatchObject({ reason: /git/ });
  const dir = makeDir();
  const id = ["-c", "user.email=t@e.com", "-c", "user.name=T"];
  const g = (...a: string[]) =>
    execFileSync("git", ["-C", dir, ...id, ...a], { encoding: "utf8" }).trim();
  const commit = (text: string) => {
    writeFileSync(join(dir, "app.txt"), text);
    g("add", "app.txt");
    g("commit", "-m", text.trim());
  };
  g("init", "-b", "main");
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  commit("before\n");
  const sha = g("rev-parse", "HEAD");
  g("checkout", "-b", "feat");
  commit("after\n");
  expect(await resolveBaseCommit(dir, "auto")).toMatchObject({ commit: sha });
  const bad = await resolveBaseCommit(dir, "nope");
  expect(bad).toMatchObject({ reason: /Unknown/ });

  const jobId = await launched(dir);
  let saw: [string, boolean, boolean] = ["", false, false];
  let baseDir = "";
  const hit = { time: "2026-10-24T18:00:00Z", tag: "s", message: "ok" };
  const mk = (baseHas: boolean) =>
    readers(tapped, {
      logs: async ({ jobId: j }) => {
        const lines = j === jobId || baseHas ? [hit] : [];
        return { verdict: "ok", lines, total: lines.length };
      },
      launchBase: async (root, owner) => {
        expect(owner).toBe(dir);
        baseDir = root;
        const txt = readFileSync(join(root, "app.txt"), "utf8");
        saw = [txt, existsSync(join(root, "node_modules")), false];
        const build = { action: "reused" as const };
        return {
          jobId: await launched(root),
          result: { verdict: "launched", root, build },
        };
      },
      stopBaseRun: async () => {
        saw[2] = true;
      },
    }).deps;

  const o = { jobId, logs: [{ tag: "s", message: "ok" }], base: "auto" };
  const b = {
    commit: sha.slice(0, 7),
    changeVerdict: "passed",
    buildAction: "reused",
  };
  const r1 = await run(o, mk(false));
  expect(r1).toMatchObject({
    verdict: "passed",
    base: { ...b, verdict: "failed" },
  });
  expect([...saw, existsSync(baseDir)]).toEqual([
    "before\n",
    true,
    true,
    false,
  ]);
  const r2 = await run({ ...o, name: "w" }, mk(true));
  expect(r2).toMatchObject({
    verdict: "unproven",
    notPassed: ["w"],
    base: { ...b, verdict: "passed" },
  });
  const s = await run(
    { jobId, baseJobId: await launched(dir), elements: [{ text: "Tapped" }] },
    mk(false),
  );
  expect(s).toMatchObject({ verdict: "error", reason: /share one device/ });
});
