import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll } from "vitest";
import { createJob, runJob } from "../src/core/jobs.ts";
import { type KeyedLedger, worktreeKey } from "../src/core/owned.ts";

export function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "emd-test-"));
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

// An Expo project; `files` add to or override the default package.json.
export const expoProject = (files: Record<string, string> = {}) =>
  makeDir({
    "package.json": JSON.stringify({ dependencies: { expo: "~58.0.0" } }),
    ...files,
  });

// The project's installed Expo CLI, stubbed: `expo config <dir> --json` prints
// the resolved config. The defaults are what Expo 58 adds on fixtures/expo.
export const expoConfig = (config: object) => ({
  "node_modules/expo/bin/cli": [
    'if (process.argv[2] !== "config" || process.argv[4] !== "--json") process.exit(1);',
    `process.stdout.write(${JSON.stringify(
      JSON.stringify({
        sdkVersion: "58.0.0",
        platforms: ["ios", "android", "web"],
        ...config,
      }),
    )});`,
  ].join("\n"),
});

const device = "829564DA-13EC-4DE7-95B0-1E3EFF6FE713";

// A finished launch job in the state dir, so there is a run to check.
export async function launchedJob(
  state: string,
  root = "/work/app",
): Promise<string> {
  const job = createJob("launch", { dir: root });
  await runJob(job.id, {
    launch: async () => ({
      verdict: "launched",
      root,
      appId: "com.emd.sandbox",
      device: { id: device, name: "iPhone 17" },
      logDir: join(state, "runs", job.id),
    }),
    check: async () => ({ verdict: "error" }),
  });
  return job.id;
}

export const cliWithEnv = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  spawnSync("node", ["dist/bin.js", ...args], { encoding: "utf8", env });
export const cli = (...args: string[]) => cliWithEnv(process.env, ...args);

export type View = {
  jobId: string;
  kind: string;
  status: string;
  step?: string;
  seconds: number;
  result?: Record<string, unknown>;
};

// The real MCP server over stdio, connected for the file's tests. `finished`
// polls a job until it succeeds or fails.
export function mcpSession(state: string) {
  const client = new Client({ name: "emd-test", version: "0.0.0" });

  beforeAll(async () => {
    await client.connect(
      new StdioClientTransport({
        command: "node",
        args: ["dist/bin.js", "mcp"],
        env: { ...process.env, EMD_STATE_DIR: state } as Record<string, string>,
      }),
    );
  });

  afterAll(async () => {
    await client.close();
  });

  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args }))
      .structuredContent as View;

  const finished = async (jobId: string): Promise<View> => {
    let job = await call("job_status", { jobId });
    for (
      let i = 0;
      i < 80 && !["succeeded", "failed"].includes(job.status);
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      job = await call("job_status", { jobId });
    }
    return job;
  };

  return { client, call, finished };
}

// A port the OS just handed out, so parallel test runs never share one.
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

// Records a free Metro port as `project`'s own in `state`. Parallel test runs
// have separate state dirs, so without this they can pick the same port and see
// each other's stub server.
export async function holdPort(state: string, project: string): Promise<void> {
  const root = realpathSync(project);
  const ledger: Omit<KeyedLedger, "key"> = {
    root,
    resources: [
      { kind: "port", id: String(await freePort()), state: "creating" },
    ],
  };
  mkdirSync(join(state, "owned"), { recursive: true });
  writeFileSync(
    join(state, "owned", `${worktreeKey(root)}.json`),
    JSON.stringify(ledger),
  );
}

export type E2eJob = {
  jobId: string;
  status: string;
  result?: {
    verdict: string;
    device?: { id: string; name: string };
    phases?: Record<string, number>;
    [key: string]: unknown;
  };
};

// An e2e MCP session on dist/bin.js. `run` starts a tool's job and waits on
// job_status until it ends. The default wait (25-30 s a call) leaves a wide
// margin under the client's timeout while a native build loads the runner (#229).
export function e2eSession(name: string) {
  const client = new Client({ name, version: "0.0.0" });
  const connect = () =>
    client.connect(
      new StdioClientTransport({
        command: "node",
        args: ["dist/bin.js", "mcp"],
        env: { ...process.env, EMD_WAIT_SECONDS: "" } as Record<string, string>,
      }),
    );
  const view = async (tool: string, input: object) =>
    (
      await client.callTool(
        { name: tool, arguments: input as Record<string, unknown> },
        { timeout: 300_000 },
      )
    ).structuredContent as E2eJob;
  const run = async (tool: string, args: object): Promise<E2eJob> => {
    let job = await view(tool, args);
    while (job.status !== "succeeded" && job.status !== "failed") {
      job = await view("job_status", { jobId: job.jobId });
    }
    return job;
  };
  return { client, connect, run };
}
