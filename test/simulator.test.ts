import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expect, test } from "vitest";
import { worktreeKey } from "../src/core/owned.ts";
import {
  appInstalled,
  type Device,
  ensureWarmBase,
  newerThan,
  parseSdkVersion,
  pickDevice,
  plainKeyboard,
  simChildrenCpu,
} from "../src/core/simulator.ts";
import { makeDir } from "./helpers.ts";

const device = (
  id: string,
  name: string,
  version: number[],
  state = "Shutdown",
): Device => ({ id, name, version, state });

const devices = [
  device("a", "iPhone 16", [18, 3]),
  device("b", "iPhone 17", [26, 5]),
  device("c", "iPad Pro 13-inch", [26, 5]),
  device("d", "iPhone 17 Pro", [26, 5]),
  device("e", "iPhone 15", [17, 5], "Booted"),
];

test("prefers a booted iPhone over a newer one", () => {
  expect(pickDevice(devices)?.id).toBe("e");
});

test("otherwise takes the newest iPhone, ignoring iPads", () => {
  const shutdown = devices.filter((d) => d.state !== "Booted");
  expect(pickDevice(shutdown)?.name).toBe("iPhone 17");
});

test("a named device wins by name or UDID, case-insensitively", () => {
  expect(pickDevice(devices, "iphone 16")?.id).toBe("a");
  expect(pickDevice(devices, "D")?.name).toBe("iPhone 17 Pro");
  expect(pickDevice(devices, "iPad Pro 13-inch")?.id).toBe("c");
});

test("returns nothing when no device matches", () => {
  expect(pickDevice(devices, "iPhone 99")).toBeUndefined();
  expect(pickDevice([device("c", "iPad", [26, 5])])).toBeUndefined();
  expect(pickDevice([])).toBeUndefined();
});

// #122: Xcode 26.6 with an iOS 27.1 runtime installed picked 27.1, and the
// build failed. With no device named, the pick stays within the SDK.
test("with no device named, skips runtimes newer than the Xcode SDK", () => {
  const withNewer = [
    ...devices.filter((d) => d.state !== "Booted"),
    device("f", "iPhone 18", [27, 1]),
    device("g", "iPhone 18 Pro", [27, 1], "Booted"),
  ];
  expect(pickDevice(withNewer)?.id).toBe("g");
  expect(pickDevice(withNewer, undefined, [26, 6])?.name).toBe("iPhone 17");
  expect(pickDevice(withNewer, "iPhone 18", [26, 6])?.id).toBe("f");
});

test("a runtime is newer than the SDK by major and minor only", () => {
  expect(newerThan(device("x", "iPhone", [27, 1]), [26, 6])).toBe(true);
  expect(newerThan(device("x", "iPhone", [26, 6, 1]), [26, 6])).toBe(false);
  expect(newerThan(device("x", "iPhone", [18, 3]), [27, 2])).toBe(false);
});

test("reads the SDK version that xcrun prints", () => {
  expect(parseSdkVersion("26.6\n")).toEqual([26, 6]);
  expect(parseSdkVersion("27.2.1\n")).toEqual([27, 2]);
  expect(parseSdkVersion("xcrun: error: SDK not found\n")).toBeUndefined();
});

// `appInstalled` with a stub `xcrun` that names a container folder.
test("appInstalled needs the container's Info.plist", async () => {
  const container = makeDir();
  const bin = makeDir({ xcrun: `#!/bin/sh\necho "${container}"\n` });
  chmodSync(join(bin, "xcrun"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  try {
    const device = { id: "D", name: "d", state: "Booted", version: [26, 5] };
    expect(await appInstalled(device, "com.emd.sandbox")).toBe(false);
    writeFileSync(join(container, "Info.plist"), "");
    expect(await appInstalled(device, "com.emd.sandbox")).toBe(true);
  } finally {
    process.env.PATH = path;
  }
});

// `plainKeyboard` with a stub `xcrun` that logs its arguments.
test("plainKeyboard turns off Predictive Text and Auto-Correction", async () => {
  const bin = makeDir();
  const calls = join(bin, "calls.log");
  writeFileSync(join(bin, "xcrun"), `#!/bin/sh\necho "$*" >> "${calls}"\n`);
  chmodSync(join(bin, "xcrun"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  try {
    const device = { id: "D", name: "d", state: "Booted", version: [26, 5] };
    await plainKeyboard(device);
    expect(
      readFileSync(calls, "utf8").split("\n").filter(Boolean).sort(),
    ).toEqual([
      "simctl spawn D defaults write com.apple.Preferences KeyboardAutocorrection -bool false",
      "simctl spawn D defaults write com.apple.Preferences KeyboardPrediction -bool false",
      "simctl spawn D defaults write com.apple.keyboard.preferences KeyboardAutocorrection -bool false",
      "simctl spawn D defaults write com.apple.keyboard.preferences KeyboardPrediction -bool false",
    ]);
  } finally {
    process.env.PATH = path;
  }
});

test("simChildrenCpu sums CPU of launchd_sim children for one simulator", () => {
  const ps = [
    "  PID  PPID  %CPU ARGS",
    " 1000     1   0.0 launchd_sim /Devices/AAA/data/var/run/launchd_bootstrap.plist",
    " 1001  1000  42.5 /RuntimeRoot/STExtractionService",
    " 1002  1000  18.2 /RuntimeRoot/assetsd",
    " 2000     1   0.0 launchd_sim /Devices/BBB/data/var/run/launchd_bootstrap.plist",
    " 2001  2000  99.0 /RuntimeRoot/other",
  ].join("\n");
  expect(simChildrenCpu(ps, "AAA")).toBe(60.7);
  expect(simChildrenCpu(ps, "BBB")).toBe(99);
  expect(simChildrenCpu(ps, "CCC")).toBeUndefined();
});

const warmPicked: Device = {
  id: "SYS-1",
  name: "iPhone 17",
  state: "Shutdown",
  version: [26, 5],
  deviceType: "SimDeviceType.iPhone-17",
  runtime: "SimRuntime.iOS-26-5",
};
type WarmFn = (d: Device[], cb?: () => void) => Promise<Device | undefined>;

async function withStubs(
  fn: (s: string, h: string, c: string, warm: WarmFn) => Promise<void>,
) {
  const [state, bin, home] = [makeDir(), makeDir(), makeDir()];
  const calls = join(bin, "calls.log");
  const put = (n: string, s: string) =>
    writeFileSync(join(bin, n), `#!/bin/sh\n${s}\n`, { mode: 0o755 });
  const create = 'case "$*" in "simctl create"*) echo BASE-UDID ;; esac';
  put("xcrun", `echo "$*" >> "${calls}"\n${create}`);
  put("plutil", `echo "plutil $*" >> "${calls}"`);
  const keys = ["PATH", "EMD_STATE_DIR", "HOME"] as const;
  const prev = keys.map((k) => process.env[k]);
  process.env.PATH = `${bin}${delimiter}${prev[0]}`;
  process.env.EMD_STATE_DIR = state;
  process.env.HOME = home;
  const warm: WarmFn = (d, cb) => ensureWarmBase(warmPicked, d, cb, 0);
  try {
    await fn(state, home, calls, warm);
  } finally {
    keys.forEach((k, i) => {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i];
    });
  }
}

test("ensureWarmBase creates, warms, reuses, and falls back", () =>
  withStubs(async (_s, home, calls, warm) => {
    let n = 0;
    const first = await warm([warmPicked], () => n++);
    expect([n, first?.id]).toEqual([1, "BASE-UDID"]);
    expect(first?.name).toMatch(/^emd-base-[0-9a-f]{12}$/);
    const log = readFileSync(calls, "utf8");
    const prefs = `${home}/Library/Developer/CoreSimulator/Devices/BASE-UDID`;
    const plist = `${prefs}/data/Library/Preferences/com.apple.Accessibility.plist`;
    expect(log).toContain("simctl create emd-base-");
    expect(log).toContain(
      `plutil -replace ApplicationAccessibilityEnabled -bool true ${plist}`,
    );
    expect(log).toContain("simctl boot BASE-UDID");
    expect(log).toContain("simctl shutdown BASE-UDID");
    if (!first) throw new Error("expected warm base");
    expect((await warm([warmPicked, first], () => n++))?.id).toBe("BASE-UDID");
    expect(n).toBe(1);
    const plain = device("x", "iPhone 17", [26, 5]);
    expect(await ensureWarmBase(plain, [])).toBeUndefined();
  }));

test("ensureWarmBase rebuilds a deleted warm base", () =>
  withStubs(async (_s, _h, _c, warm) => {
    let n = 0;
    expect((await warm([warmPicked], () => n++))?.id).toBe("BASE-UDID");
    expect((await warm([warmPicked], () => n++))?.id).toBe("BASE-UDID");
    expect(n).toBe(2);
  }));

test("ensureWarmBase recovers dead creator and skips live creator", () =>
  withStubs(async (state, _h, calls, warm) => {
    const root = `base:${warmPicked.deviceType}:${warmPicked.runtime}`;
    const key = worktreeKey(root);
    const name = `emd-base-${key}`;
    mkdirSync(join(state, "owned"), { recursive: true });
    const put = (pid: number) => {
      const r = { kind: "simulatorBase", id: name, state: "creating", pid };
      const body = JSON.stringify({ root, resources: [r] });
      writeFileSync(join(state, "owned", `${key}.json`), body);
    };
    put(process.pid);
    expect(await warm([warmPicked])).toBeUndefined();
    expect(() => readFileSync(calls, "utf8")).toThrow();
    put(999_999);
    const stale = { ...warmPicked, id: "STALE-UDID", name, state: "Booted" };
    expect((await warm([warmPicked, stale]))?.id).toBe("BASE-UDID");
    const log = readFileSync(calls, "utf8");
    expect(log).toContain("simctl shutdown STALE-UDID");
    expect(log).toContain("simctl delete STALE-UDID");
    expect(log).toContain(`simctl create ${name}`);
  }));
