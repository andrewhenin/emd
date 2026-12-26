import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { launchedJob, makeDir, mcpSession } from "./helpers.ts";

// tap by id or text through the real CLI and MCP server, with stand-ins for
// AXe, xcrun and Maestro first on the PATH: AXe taps any element but "missing"
// and records its arguments, Maestro always fails.
const bins = makeDir();
const log = join(bins, "axe.log");
writeFileSync(
  join(bins, "axe"),
  `#!/bin/sh
if [ "$1" = "tap" ] && [ "$2" = "--help" ]; then
  if [ "\${STUB_AXE_OLD:-}" = "1" ]; then
    echo "USAGE: axe tap [-x <x>] [-y <y>] [--id <id>] [--label <label>] --udid <udid>"
  else
    echo "USAGE: axe tap [-x <x>] [-y <y>] [--tap-style <tap-style>] --udid <udid>"
  fi
  exit 0
fi
echo "$@" >> "${log}"
case "$*" in *--tap-style*)
  if [ "\${STUB_AXE_OLD:-}" = "1" ]; then
    echo "Error: Unknown option '--tap-style'" >&2
    exit 64
  fi
  ;;
esac
case "$*" in *missing*) echo "No accessibility element matched" >&2; exit 1;; esac
`,
);
writeFileSync(
  join(bins, "xcrun"),
  `#!/bin/sh
echo "\${STUB_IOS_SDK:-27.0}"
`,
);
writeFileSync(join(bins, "maestro"), "#!/bin/sh\nexit 1\n");
chmodSync(join(bins, "axe"), 0o755);
chmodSync(join(bins, "xcrun"), 0o755);
chmodSync(join(bins, "maestro"), 0o755);
process.env.PATH = `${bins}:${process.env.PATH}`;

const state = makeDir();
process.env.EMD_STATE_DIR = state;
const { client } = mcpSession(state);
const mcp = async (args: Record<string, unknown>) =>
  (await client.callTool({ name: "tap", arguments: args })).structuredContent;
const fromCli = (args: string[], env: Record<string, string> = {}) => {
  const run = spawnSync("node", ["dist/bin.js", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { status: run.status, result: JSON.parse(run.stdout) };
};

test("a tap by id or text gives AXe 10 s to wait and reports its seconds", async () => {
  const jobId = await launchedJob(state);

  const byId = fromCli(["tap", jobId, "--id", "save-button"]);
  expect(byId.status).toBe(0);
  expect(byId.result).toMatchObject({ verdict: "sent", backend: "axe" });
  expect(byId.result.seconds).toBeGreaterThanOrEqual(0);
  expect(await mcp({ jobId, text: "Save" })).toMatchObject({
    verdict: "sent",
    backend: "axe",
  });

  const calls = readFileSync(log, "utf8");
  expect(calls).toMatch(
    /--id save-button --wait-timeout 10 --tap-style physical/,
  );
  expect(calls).toMatch(/--label Save --wait-timeout 10 --tap-style physical/);
});

test("an element that never appears is not tapped, and the result gives the backend's reason and the seconds", async () => {
  const jobId = await launchedJob(state);
  const never = fromCli(["tap", jobId, "--id", "missing"]);
  expect(never.status).toBe(1);
  expect(never.result.verdict).toBe("failed");
  expect(never.result.reason).toContain("No accessibility element matched");
  expect(typeof never.result.seconds).toBe("number");
  expect(await mcp({ jobId, id: "missing" })).toMatchObject({
    verdict: "failed",
    reason: expect.stringContaining("No accessibility element matched"),
  });
});

test("a tap at a point does not wait and reports no seconds", async () => {
  const jobId = await launchedJob(state);
  const point = fromCli(["tap", jobId, "--x", "10", "--y", "20"]);
  expect(point.result.verdict).toBe("sent");
  expect(point.result.seconds).toBeUndefined();
  expect(readFileSync(log, "utf8")).toMatch(
    /-x 10 -y 20 --tap-style physical$/m,
  );
});

test("on Xcode 26, a tap keeps AXe's default style", async () => {
  const jobId = await launchedJob(state);
  const tapped = fromCli(["tap", jobId, "--id", "xcode26-button"], {
    STUB_IOS_SDK: "26.5",
  });
  expect(tapped.status).toBe(0);
  expect(tapped.result).toMatchObject({ verdict: "sent", backend: "axe" });
  expect(readFileSync(log, "utf8")).toMatch(
    /--id xcode26-button --wait-timeout 10$/m,
  );
});

test("an older AXe without --tap-style still taps on Xcode 27", async () => {
  const jobId = await launchedJob(state);
  const tapped = fromCli(["tap", jobId, "--id", "older-axe-button"], {
    STUB_IOS_SDK: "27.0",
    STUB_AXE_OLD: "1",
  });
  expect(tapped.status).toBe(0);
  expect(tapped.result).toMatchObject({ verdict: "sent", backend: "axe" });
  expect(readFileSync(log, "utf8")).toMatch(
    /--id older-axe-button --wait-timeout 10$/m,
  );
});
