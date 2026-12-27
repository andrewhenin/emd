import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { confirm, removeLedger, reserve, worktreeKey } from "./owned.js";
import { runTool } from "./tool.js";

export type Device = {
  id: string;
  name: string;
  state: string;
  // iOS version from the runtime id, e.g. [26, 5].
  version: number[];
  deviceType?: string;
  runtime?: string;
};

type SimctlList = {
  devices: Record<
    string,
    {
      udid: string;
      name: string;
      state: string;
      isAvailable?: boolean;
      deviceTypeIdentifier?: string;
    }[]
  >;
};

export async function listDevices(): Promise<Device[]> {
  const { stdout } = await runTool(
    "simctl list",
    "xcrun",
    ["simctl", "list", "devices", "available", "--json"],
    60,
  );
  const { devices } = JSON.parse(stdout) as SimctlList;
  return Object.entries(devices).flatMap(([runtime, list]) => {
    const match = runtime.match(/\.iOS-([\d-]+)$/);
    if (!match?.[1]) return [];
    const version = match[1].split("-").map(Number);
    return list
      .filter((d) => d.isAvailable !== false)
      .map((d) => ({
        id: d.udid,
        name: d.name,
        state: d.state,
        version,
        ...(d.deviceTypeIdentifier && { deviceType: d.deviceTypeIdentifier }),
        runtime,
      }));
  });
}

const newest = (a: Device, b: Device): number => {
  for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
    const diff = (b.version[i] ?? 0) - (a.version[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.name.localeCompare(b.name);
};

// A named device wins; otherwise a booted iPhone; otherwise the newest iPhone.
// With no device named, only runtimes that `sdk` (the selected Xcode's iOS
// simulator SDK) can build for.
export function pickDevice(
  devices: Device[],
  wanted?: string,
  sdk?: number[],
): Device | undefined {
  const sorted = [...devices].sort(newest);
  if (wanted) {
    const key = wanted.toLowerCase();
    return sorted.find(
      (d) => d.id.toLowerCase() === key || d.name.toLowerCase() === key,
    );
  }
  const iphones = sorted.filter(
    (d) => d.name.startsWith("iPhone") && !(sdk && newerThan(d, sdk)),
  );
  return iphones.find((d) => d.state === "Booted") ?? iphones[0];
}

// True when the device's iOS major.minor is newer than `sdk`'s. A patch
// runtime (26.6.1) builds with its SDK (26.6).
export function newerThan(device: Device, sdk: number[]): boolean {
  for (let i = 0; i < 2; i++) {
    const diff = (device.version[i] ?? 0) - (sdk[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

// The selected Xcode's iOS simulator SDK version, e.g. [26, 6]; undefined when
// xcrun cannot tell, so the pick is not limited.
export async function simulatorSdk(): Promise<number[] | undefined> {
  try {
    const { stdout } = await runTool(
      "xcrun --show-sdk-version",
      "xcrun",
      ["--sdk", "iphonesimulator", "--show-sdk-version"],
      60,
    );
    return parseSdkVersion(stdout);
  } catch {
    return undefined;
  }
}

export function parseSdkVersion(output: string): number[] | undefined {
  const match = output.trim().match(/^(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

export async function boot(device: Device): Promise<void> {
  if (device.state !== "Booted") {
    try {
      await runTool("simctl boot", "xcrun", ["simctl", "boot", device.id], 120);
    } catch (error) {
      // Booting a device that is already booted is not a failure.
      if (!/current state: Booted/i.test(String(error))) throw error;
    }
  }
  await runTool(
    "simctl bootstatus",
    "xcrun",
    ["simctl", "bootstatus", device.id, "-b"],
    300,
  );
}

const accessibilityKey = "ApplicationAccessibilityEnabled";

// Whether application accessibility is on. An app that starts while it is off
// can show AXe an empty tree on some iOS versions (docs/findings.md).
export async function appAccessibilityOn(device: Device): Promise<boolean> {
  try {
    const { stdout } = await runTool(
      "simctl spawn defaults read",
      "xcrun",
      [
        "simctl",
        "spawn",
        device.id,
        "defaults",
        "read",
        "com.apple.Accessibility",
        accessibilityKey,
      ],
      60,
    );
    return stdout.trim() === "1";
  } catch {
    return false;
  }
}

// Sets a boolean preference inside the simulator. It stays on the device; an
// app that is already running must restart to see it.
async function writeBool(
  device: Device,
  domain: string,
  key: string,
  value: boolean,
): Promise<void> {
  await runTool(
    "simctl spawn defaults write",
    "xcrun",
    [
      "simctl",
      "spawn",
      device.id,
      "defaults",
      "write",
      domain,
      key,
      "-bool",
      String(value),
    ],
    60,
  );
}

// Turns it on, on a simulator EMD made.
export async function enableAppAccessibility(device: Device): Promise<void> {
  await writeBool(device, "com.apple.Accessibility", accessibilityKey, true);
}

// Turns off Predictive Text and Auto-Correction on a simulator EMD made, as
// Appium's WebDriverAgent does before tests (same keys). Predictions add new
// text to the screen while `type` waits for its keys, and corrections change
// the typed text.
export async function plainKeyboard(device: Device): Promise<void> {
  await Promise.all(
    // iOS 26 reads them from com.apple.keyboard.preferences: written only to
    // com.apple.Preferences, the bar still showed in 40 of 40 typing attempts,
    // and 0 of 20 with both (experiments/input-probe.md).
    ["com.apple.Preferences", "com.apple.keyboard.preferences"].flatMap(
      (domain) =>
        ["KeyboardPrediction", "KeyboardAutocorrection"].map((key) =>
          writeBool(device, domain, key, false),
        ),
    ),
  );
}

// Stops the app if it runs; a later launch then starts it fresh. Not running is
// not a failure.
export async function terminateApp(
  device: Device,
  appId: string,
): Promise<void> {
  try {
    await runTool(
      "simctl terminate",
      "xcrun",
      ["simctl", "terminate", device.id, appId],
      60,
    );
  } catch {}
}

// Returns the app's pid. Brings the app forward if it is already running.
export async function launchApp(
  device: Device,
  appId: string,
): Promise<number> {
  const { stdout } = await runTool(
    "simctl launch",
    "xcrun",
    ["simctl", "launch", device.id, appId],
    120,
  );
  const pid = Number(stdout.trim().split(":").pop());
  if (!Number.isInteger(pid)) throw new Error(`unexpected output: ${stdout}`);
  return pid;
}

// True when the app is installed on the device. `simctl` can name a container
// whose app files are gone, so the app's Info.plist must exist.
export async function appInstalled(
  device: Device,
  appId: string,
): Promise<boolean> {
  try {
    const { stdout } = await runTool(
      "simctl get_app_container",
      "xcrun",
      ["simctl", "get_app_container", device.id, appId],
      60,
    );
    return existsSync(join(stdout.trim(), "Info.plist"));
  } catch {
    return false;
  }
}

// Installs a built `.app` on the device.
export async function installApp(
  device: Device,
  appPath: string,
): Promise<void> {
  await runTool(
    "simctl install",
    "xcrun",
    ["simctl", "install", device.id, appPath],
    120,
  );
}

// A new simulator with the same type and runtime as `base`; returns its UDID.
// The base must be shut down.
export async function cloneDevice(base: Device, name: string): Promise<string> {
  const { stdout } = await runTool(
    "simctl clone",
    "xcrun",
    ["simctl", "clone", base.id, name],
    300,
  );
  return stdout.trim();
}

export type Simulator = { id: string; name: string; state: string };

// Every simulator on the machine, available or not.
export async function listSimulators(): Promise<Simulator[]> {
  const { stdout } = await runTool(
    "simctl list",
    "xcrun",
    ["simctl", "list", "devices", "--json"],
    60,
  );
  const { devices } = JSON.parse(stdout) as SimctlList;
  return Object.values(devices).flatMap((list) =>
    list.map((d) => ({ id: d.udid, name: d.name, state: d.state })),
  );
}

// Shuts a simulator down if it is booted, then deletes it. Each step names the
// simulator, so a failure says which one.
export async function removeSimulator(device: Simulator): Promise<void> {
  const simctl = (action: string) =>
    runTool(
      `simctl ${action} ${device.id}`,
      "xcrun",
      ["simctl", action, device.id],
      120,
    );
  if (device.state === "Booted") {
    try {
      await simctl("shutdown");
    } catch (error) {
      if (!/current state: Shutdown/i.test(String(error))) throw error;
    }
  }
  await simctl("delete");
}

// Total %CPU of `launchd_sim` children for `udid`, from `ps -axo pid,ppid,pcpu,args`.
export function simChildrenCpu(ps: string, udid: string): number | undefined {
  let pid: number | undefined;
  const rows: [number, number][] = [];
  for (const line of ps.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
    if (!m) continue;
    if (m[4]?.includes("launchd_sim") && m[4].includes(udid))
      pid = Number(m[1]);
    rows.push([Number(m[2]), Number(m[3]) || 0]);
  }
  if (pid === undefined) return undefined;
  const total = rows.reduce((s, [ppid, c]) => (ppid === pid ? s + c : s), 0);
  return Math.round(total * 10) / 10;
}

// Waits until first-boot daemons settle: child CPU < 15% for 3 × 5 s checks
// after >= 10 s, or up to `maxSeconds` (experiments/warm-base.md).
async function waitUntilSettled(udid: string, maxSeconds = 120): Promise<void> {
  const started = Date.now();
  const elapsed = () => (Date.now() - started) / 1000;
  const args = ["-axo", "pid,ppid,pcpu,args"];
  for (let quiet = 0; elapsed() < maxSeconds; ) {
    await new Promise((r) => setTimeout(r, 5000));
    const ps = await runTool("ps", "ps", args, 30).catch(() => undefined);
    const cpu = simChildrenCpu(ps?.stdout ?? "", udid);
    if (elapsed() >= 10 && (cpu === undefined || cpu < 15)) {
      if (++quiet >= 3) return;
    } else quiet = 0;
  }
}

// Writes ApplicationAccessibilityEnabled=true before first boot (#206).
async function preEnableA11y(udid: string): Promise<void> {
  const dir = join(
    homedir(),
    `Library/Developer/CoreSimulator/Devices/${udid}/data/Library/Preferences`,
  );
  mkdirSync(dir, { recursive: true });
  const plist = join(dir, "com.apple.Accessibility.plist");
  const pl = (args: string[]) => runTool("plutil", "plutil", args, 30);
  if (!existsSync(plist)) await pl(["-create", "binary1", plist]);
  await pl(["-replace", accessibilityKey, "-bool", "true", plist]);
}

function pidAlive(pid?: number): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Returns an EMD-owned warm base simulator for `picked`'s type and runtime,
// creating, warming and shutting it down once if needed (#206). Falls back to
// undefined on any error or missing metadata.
export async function ensureWarmBase(
  picked: Device,
  devices: Device[],
  onWarm?: () => void,
  settleSeconds = 120,
): Promise<Device | undefined> {
  const { deviceType, runtime } = picked;
  if (!deviceType || !runtime) return undefined;
  const root = `base:${deviceType}:${runtime}`;
  const key = worktreeKey(root);
  const name = `emd-base-${key}`;
  const match = (id: string) =>
    devices.find((d) => d.id === id || d.name === name);
  let claimed = false;
  let reclaimed = false;
  const pick = () => {
    claimed = true;
    return name;
  };
  const reclaim = (e: { state: string; id: string; pid?: number }) => {
    const stale = e.state === "owned" ? !match(e.id) : !pidAlive(e.pid);
    if (stale) reclaimed = true;
    return stale;
  };
  const entry = await reserve(root, "simulatorBase", pick, reclaim).catch(
    () => undefined,
  );
  if (!entry) return undefined;
  if (entry.state === "owned") {
    const existing = match(entry.id);
    return existing?.state === "Shutdown" ? existing : undefined;
  }
  if (!claimed) return undefined;
  let id: string | undefined;
  let removing = false;
  try {
    onWarm?.();
    if (reclaimed) {
      for (const stale of devices.filter((d) => d.name === name)) {
        removing = true;
        await removeSimulator(stale);
      }
      removing = false;
    }
    const simctl = (...args: string[]) =>
      runTool(`simctl ${args[0]}`, "xcrun", ["simctl", ...args], 120);
    const { stdout } = await simctl("create", name, deviceType, runtime);
    id = stdout.trim();
    await preEnableA11y(id).catch(() => {});
    const created: Device = { ...picked, id, name, state: "Shutdown" };
    await boot(created);
    await waitUntilSettled(id, settleSeconds);
    await simctl("shutdown", id).catch((e) => {
      if (!/current state: Shutdown/i.test(String(e))) throw e;
    });
    confirm(root, "simulatorBase", id, name);
    return created;
  } catch {
    if (removing) return undefined;
    try {
      if (id) await removeSimulator({ id, name, state: "Booted" });
    } catch {
      return undefined;
    }
    removeLedger(key);
    return undefined;
  }
}
