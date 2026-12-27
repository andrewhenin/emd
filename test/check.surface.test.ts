import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { expect, test } from "vitest";
import { createJob, runJob } from "../src/core/jobs.ts";
import { stopCaptures } from "../src/core/logs.ts";
import { reserve } from "../src/core/owned.ts";
import { launchedJob, makeDir, mcpSession, cli as run } from "./helpers.ts";

// The `check` paths that need no simulator, through the real CLI and the real
// MCP server (which runs each check as a job in a real worker process), so
// they run on any OS. Real checks are test/e2e/launch.test.ts.
const state = makeDir();
process.env.EMD_STATE_DIR = state;
const { client, call, finished } = mcpSession(state);

const cli = (...args: string[]) => run("check", ...args);

test("MCP server exposes the check tool", async () => {
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name)).toContain("check");
});

test.each([
  [
    "no expectation",
    ["deadbeef"],
    { jobId: "deadbeef" },
    { verdict: "error" },
    /at least one expectation/,
  ],
  [
    "an unknown job",
    ["deadbeef", "--log", "smoke"],
    { jobId: "deadbeef", logs: [{ tag: "smoke" }] },
    { verdict: "error" },
    /No job with id/,
  ],
])(
  "%s: the CLI blocks, MCP returns the same result in one call or as a job",
  async (_name, args, mcpArgs, shape, reason) => {
    const run = cli(...args);
    expect(run.status).toBe(1);
    const fromCli = JSON.parse(run.stdout);
    expect(fromCli).toMatchObject(shape);
    expect(fromCli.reason).toMatch(reason);

    // A check that ends within the wait returns its result in this one call.
    const done = await call("check", mcpArgs);
    expect(done).toMatchObject({ kind: "check", status: "failed" });
    expect(done.result).toEqual(fromCli);

    // With no wait, the call returns the job, and job_status gives the same.
    const started = Date.now();
    const job = await call("check", { ...mcpArgs, waitSeconds: 0 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(job).toMatchObject({ kind: "check", status: "queued" });
    const later = await finished(job.jobId);
    expect(later).toMatchObject({ kind: "check", status: "failed" });
    expect(later.result).toEqual(fromCli);
  },
);

test("the CLI turns flags into expectations and refuses bad ones", () => {
  const withBadElement = cli("deadbeef", "--element", "bogus");
  expect(withBadElement.status).toBe(2);
  expect(withBadElement.stderr).toContain("--element");
  expect(cli("deadbeef", "--element", "{not json").status).toBe(2);
  expect(cli("deadbeef", "--agent", "maybe").status).toBe(2);
  // Well-formed flags get as far as the job lookup.
  const run = cli(
    "deadbeef",
    "--log",
    "smoke=tapped",
    "--element",
    "id=smoke-button",
    "--element",
    '{"text":"Tapped"}',
    "--agent",
    "pass",
    "--name",
    "my first check",
  );
  expect(JSON.parse(run.stdout).reason).toMatch(/No job with id/);
});

test("neither the CLI nor the MCP tool lets the agent set the limit or reset the count", async () => {
  for (const flag of ["--retry-limit", "--reset"]) {
    expect(cli("deadbeef", "--log", "smoke", flag, "1").stderr).toMatch(
      /Unknown option/,
    );
  }
  const { tools } = await client.listTools();
  const input = tools.find((t) => t.name === "check")?.inputSchema;
  expect(Object.keys(input?.properties ?? {})).toEqual([
    "jobId",
    "logs",
    "elements",
    "name",
    "agentReading",
    "actions",
    "base",
    "baseJobId",
    "waitSeconds",
  ]);
});

// #140: a log line that reaches the capture a moment after the check starts.
test("a check through the CLI passes on a line that arrives late", async () => {
  const jobId = await launchedJob(state);
  const logDir = join(state, "runs", jobId);
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "app.ndjson"), "");
  const child = spawn(
    "node",
    ["dist/bin.js", "check", jobId, "--log", "smoke=tapped"],
    { env: process.env },
  );
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  const exited = new Promise((resolve) => child.on("close", resolve));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  // The shape `log stream --style ndjson` writes (test/logs.test.ts).
  const timestamp = new Date()
    .toISOString()
    .replace("T", " ")
    .replace("Z", "+0000");
  appendFileSync(
    join(logDir, "app.ndjson"),
    `${JSON.stringify({ timestamp, eventMessage: "[EMD:smoke] tapped", messageType: "Info" })}\n`,
  );
  await exited;
  const result = JSON.parse(stdout);
  expect(result).toMatchObject({ verdict: "passed" });
  expect(result.waited).toBeGreaterThanOrEqual(1);
}, 15_000);

// #207: an action runs through the same code as the tap tool, in the worker.
test("a check's failed action ends it as an error over MCP, before any read", async () => {
  const jobId = await launchedJob(state);
  const done = await call("check", {
    jobId,
    logs: [{ tag: "smoke" }],
    name: "after-actions",
    actions: [{ tap: {} }, { swipe: "up" }],
  });
  expect(done).toMatchObject({ kind: "check", status: "failed" });
  expect(done.result).toMatchObject({
    verdict: "error",
    reason: expect.stringMatching(/Action 1 \(tap\) failed: Give one target/),
    actions: [{ verdict: "failed" }],
  });
});

// #272: a check counts as passed only if it fails on the base run.
function writeLog(dir: string, jobId: string, msg?: string) {
  const logDir = join(dir, "runs", jobId);
  mkdirSync(logDir, { recursive: true });
  const ts = new Date().toISOString().replace("T", " ").replace("Z", "+0000");
  const row = msg
    ? `${JSON.stringify({ timestamp: ts, eventMessage: msg, messageType: "Info" })}\n`
    : "";
  writeFileSync(join(logDir, "app.ndjson"), row);
}

const gitRepo = (a: Record<string, string>, b: Record<string, string>) => {
  const dir = makeDir(a);
  if (a.gradlew) chmodSync(join(dir, "gradlew"), 0o755);
  const g = (...x: string[]) =>
    execFileSync("git", [
      "-C",
      dir,
      "-c",
      "user.email=t@e",
      "-c",
      "user.name=T",
      ...x,
    ]);
  g("init", "-b", "main");
  g("add", "-A");
  g("commit", "-m", "base");
  g("checkout", "-b", "feat");
  for (const [k, v] of Object.entries(b)) writeFileSync(join(dir, k), v);
  g("add", "-A");
  g("commit", "-m", "change");
  return realpathSync(dir);
};

test.each([
  ["fails on base", undefined, 0, "passed", "failed", []],
  ["passes on both", "[EMD:smoke] fixed", 1, "unproven", "passed", ["c"]],
])("CLI --base-job (%s)", async (_, line, status, verdict, bv, np) => {
  const [cJob, bJob] = [await launchedJob(state), await launchedJob(state)];
  writeLog(state, cJob, "[EMD:smoke] fixed");
  writeLog(state, bJob, line);
  const res = cli(
    cJob,
    "--log",
    "smoke=fixed",
    "--name",
    "c",
    "--base-job",
    bJob,
  );
  expect(res.status).toBe(status);
  const out = JSON.parse(res.stdout);
  const base = { verdict: bv, changeVerdict: "passed" };
  expect(out).toMatchObject({ verdict, base: { jobId: bJob, ...base } });
  const m = JSON.parse(
    readFileSync(join(out.evidenceDir, "manifest.json"), "utf8"),
  );
  expect(m.checks[0].result).toMatchObject({ verdict, base });
  expect(m.notPassed.map((n: { name: string }) => n.name)).toEqual(np);
});

test("CLI --base reports not_comparable when the lockfile differs", async () => {
  const dir = gitRepo(
    {
      "package.json": '{"dependencies":{"expo":"54.0.0"}}\n',
      "package-lock.json": '{"a":1}\n',
    },
    { "package-lock.json": '{"a":2}\n' },
  );
  const jobId = await launchedJob(state, dir);
  writeLog(state, jobId, "[EMD:smoke] fixed");
  const res = cli(
    jobId,
    "--log",
    "smoke=fixed",
    "--name",
    "lk",
    "--base",
    "auto",
  );
  expect(res.status).toBe(1);
  expect(JSON.parse(res.stdout)).toMatchObject({
    verdict: "error",
    reason: expect.stringMatching(/not comparable.*package-lock\.json/),
    base: { verdict: "not_comparable", changeVerdict: "passed" },
  });
});

test("CLI --base restores the change app and log capture afterward", async () => {
  const gw = (t: string) =>
    `#!/bin/sh\nmkdir -p app/build/outputs/apk/debug\nprintf '{"applicationId":"com.emd.t","elements":[{"outputFile":"a.apk"}]}' > app/build/outputs/apk/debug/output-metadata.json\necho ${t} > app/build/outputs/apk/debug/a.apk\n`;
  const base = {
    "package-lock.json": '{"a":1}\n',
    "settings.gradle": "",
    "app/build.gradle": 'plugins { id("com.android.application") }\n',
    gradlew: gw("base"),
  };
  const dir = gitRepo(base, {
    "package-lock.json": '{"a":2}\n',
    gradlew: gw("change"),
  });
  await reserve(dir, "emulator", () => "5554");
  const bin = makeDir();
  const cur = join(bin, "cur");
  const adb = `#!/bin/sh\ncase "$*" in\n  devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;\n  *"avd name"*) printf 'emd-test\\nOK\\n' ;;\n  *"ro.product.cpu.abi"*) echo arm64-v8a ;;\n  *"install -r"*) cp "$5" "${cur}" ;;\n  *"resolve-activity"*) echo com.emd.t/.Main ;;\n  *"pidof"*) echo 4242 ;;\n  *"logcat -v"*) echo "1700000000.000 1 1 I A: [EMD:smoke] $(cat "${cur}")-live"; exec sleep 30 ;;\nesac\n`;
  writeFileSync(join(bin, "adb"), adb);
  chmodSync(join(bin, "adb"), 0o755);
  const job = createJob("launch", { dir, platform: "android" });
  const logDir = join(state, "runs", job.id);
  mkdirSync(logDir, { recursive: true });
  writeFileSync(
    join(logDir, "app.logcat"),
    "1700000000.000 1 1 I A: [EMD:smoke] change\n",
  );
  const result = {
    verdict: "launched" as const,
    root: dir,
    platform: "android" as const,
    appId: "com.emd.t",
    device: { id: "emulator-5554", name: "emd-test" },
    logDir,
  };
  await runJob(job.id, {
    launch: async () => result,
    check: async () => ({ verdict: "error" }),
  });
  const env = {
    ...process.env,
    EMD_STATE_DIR: state,
    ANDROID_HOME: "",
    ANDROID_SDK_ROOT: "",
    PATH: `${bin}${delimiter}${process.env.PATH}`,
  };
  const runCli = (...a: string[]) =>
    spawnSync("node", ["dist/bin.js", "check", ...a], {
      encoding: "utf8",
      env,
    });
  try {
    const r1 = runCli(
      job.id,
      "--log",
      "smoke=change",
      "--name",
      "r1",
      "--base",
      "auto",
    );
    expect(JSON.parse(r1.stdout), r1.stdout).toMatchObject({
      verdict: "passed",
      base: { verdict: "failed", changeVerdict: "passed" },
    });
    expect(r1.status).toBe(0);
    expect(readFileSync(cur, "utf8").trim()).toBe("change");
    const r2 = runCli(job.id, "--log", "smoke=change-live", "--name", "r2");
    expect(r2.status).toBe(0);
    expect(JSON.parse(r2.stdout)).toMatchObject({ verdict: "passed" });
  } finally {
    await stopCaptures(dir);
  }
}, 30_000);
