import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { expoConfig, expoProject, makeDir } from "./helpers.ts";

// An empty HOME: agent configs in the real one add a cleanup hook check.
const doctor = (...args: string[]) => {
  const run = spawnSync("node", ["dist/bin.js", "doctor", ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: makeDir() },
  });
  return { status: run.status, result: JSON.parse(run.stdout) };
};

// Through the real CLI. Off macOS, the iOS checks stop at "macos" with a fix.
test.skipIf(process.platform === "darwin")(
  "off macOS, an iOS project gets Node, then macOS missing with its fix",
  () => {
    const dir = expoProject(
      expoConfig({ platforms: ["ios"], ios: { bundleIdentifier: "com.x" } }),
    );
    const { status, result } = doctor(dir);
    expect(status).toBe(1);
    expect(result).toEqual({
      verdict: "missing",
      platforms: { ios: "missing" },
      checks: [
        { name: "node", status: "ok", detail: expect.any(String) },
        {
          name: "macos",
          platform: "ios",
          status: "missing",
          detail: process.platform,
          fix: expect.stringMatching(/macOS/),
        },
      ],
    });
  },
);

test("an Android project gets only Android checks, each missing one with a fix", () => {
  const { result } = doctor("fixtures/android-native");
  expect(Object.keys(result.platforms)).toEqual(["android"]);
  const names = result.checks.map((c: { name: string }) => c.name);
  expect(names[0]).toBe("node");
  expect(names).toContain("adb");
  expect(names).not.toContain("macos");
  for (const check of result.checks) {
    if (check.status === "missing") expect(check.fix).toBeTruthy();
  }
});

test("outside a project, both platforms are checked and each missing item has a fix", () => {
  const { status, result } = doctor();
  expect(Object.keys(result.platforms).sort()).toEqual(["android", "ios"]);
  expect(status).toBe(result.verdict === "ready" ? 0 : 1);
  expect(result.verdict).toBe(
    Object.values(result.platforms).includes("ready") ? "ready" : "missing",
  );
  for (const check of result.checks) {
    if (check.status === "missing") expect(check.fix).toBeTruthy();
  }
});

test("doctor reports whether each found agent has the cleanup hook", () => {
  const home = makeDir();
  mkdirSync(join(home, ".claude"), { recursive: true });
  const env = { ...process.env, HOME: home };
  const args = ["dist/bin.js", "doctor", "fixtures/android-native"];
  const hook = () => {
    const out = spawnSync("node", args, { encoding: "utf8", env }).stdout;
    return JSON.parse(out).checks.find(
      (c: { name: string }) => c.name === "cleanup hook",
    )?.status;
  };
  expect(hook()).toBe("missing");
  const h = { hooks: [{ type: "command", command: "emd gc --apply --hook" }] };
  const body = JSON.stringify({ hooks: { SessionEnd: [h] } });
  writeFileSync(join(home, ".claude/settings.json"), body);
  expect(hook()).toBe("ok");
});
