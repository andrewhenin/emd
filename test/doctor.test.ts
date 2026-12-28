import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { cocoaPodsCheck, needsCocoaPods } from "../src/core/doctor.ts";
import { cli, expoConfig, expoProject, makeDir } from "./helpers.ts";

const doctor = (...args: string[]) => {
  const run = cli("doctor", ...args);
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

test("needsCocoaPods is true for Expo iOS and Podfile projects, false otherwise", () => {
  const empty = makeDir();
  const rootPodfile = makeDir({ Podfile: "platform :ios, '15.0'\n" });
  const iosPodfile = makeDir({ "ios/Podfile": "platform :ios, '15.0'\n" });
  expect(
    needsCocoaPods({
      verdict: "detected",
      root: empty,
      stack: "expo",
      platforms: ["ios", "android"],
    }),
  ).toBe(true);
  expect(
    needsCocoaPods({
      verdict: "detected",
      root: empty,
      stack: "expo",
      platforms: ["android"],
    }),
  ).toBe(false);
  expect(
    needsCocoaPods({
      verdict: "detected",
      root: rootPodfile,
      stack: "xcode",
      platforms: ["ios"],
    }),
  ).toBe(true);
  expect(
    needsCocoaPods({
      verdict: "detected",
      root: iosPodfile,
      stack: "xcode",
      platforms: ["ios"],
    }),
  ).toBe(true);
  expect(
    needsCocoaPods({
      verdict: "detected",
      root: empty,
      stack: "xcode",
      platforms: ["ios"],
    }),
  ).toBe(false);
  expect(needsCocoaPods({ verdict: "none", root: empty })).toBe(false);
});

test("cocoaPodsCheck reports ok with version when pod runs, missing with fix when absent", async () => {
  const saved = process.env.PATH;
  try {
    process.env.PATH = makeDir();
    const missing = await cocoaPodsCheck();
    expect(missing).toEqual({
      name: "cocoapods",
      platform: "ios",
      status: "missing",
      detail: expect.any(String),
      fix: expect.stringMatching(/brew install cocoapods/),
    });

    const bin = makeDir({ pod: "#!/bin/sh\necho 1.16.2\n" });
    chmodSync(join(bin, "pod"), 0o755);
    process.env.PATH = `${bin}:${saved ?? ""}`;
    expect(await cocoaPodsCheck()).toEqual({
      name: "cocoapods",
      platform: "ios",
      status: "ok",
      detail: "1.16.2",
    });
  } finally {
    process.env.PATH = saved;
  }
});

test.runIf(process.platform === "darwin")(
  "on macOS, doctor checks CocoaPods for Expo iOS and skips it for native Xcode without a Podfile",
  () => {
    const dir = expoProject(
      expoConfig({ platforms: ["ios"], ios: { bundleIdentifier: "com.x" } }),
    );
    const runWithPod = (script: string) => {
      const bin = makeDir({ pod: script });
      chmodSync(join(bin, "pod"), 0o755);
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
      const out = spawnSync("node", ["dist/bin.js", "doctor", dir], {
        encoding: "utf8",
        env,
      });
      return { status: out.status, result: JSON.parse(out.stdout) };
    };

    const broken = runWithPod("#!/bin/sh\nexit 1\n");
    expect(broken.status).toBe(1);
    expect(broken.result.platforms.ios).toBe("missing");
    expect(broken.result.checks).toContainEqual({
      name: "cocoapods",
      platform: "ios",
      status: "missing",
      detail: expect.any(String),
      fix: expect.stringMatching(/brew install cocoapods/),
    });

    const ok = runWithPod("#!/bin/sh\necho 1.16.2\n");
    expect(ok.result.checks).toContainEqual({
      name: "cocoapods",
      platform: "ios",
      status: "ok",
      detail: "1.16.2",
    });

    const native = doctor("fixtures/ios-native").result;
    expect(native.checks.map((c: { name: string }) => c.name)).not.toContain(
      "cocoapods",
    );
  },
);
