import { spawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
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
  const row = { timestamp: ts, eventMessage: msg, messageType: "Info" };
  writeFileSync(
    join(logDir, "app.ndjson"),
    msg ? `${JSON.stringify(row)}\n` : "",
  );
}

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
