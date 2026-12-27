import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { detect } from "./detect.js";
import { axeDir, axePin } from "./device/axe.js";
import { detectEnvironment } from "./device/backend.js";
import { type DoctorResult, doctor } from "./doctor.js";
import {
  type AgentId,
  agents,
  hasCleanupHook,
  installCleanupHook,
} from "./hooks.js";
import { firstLine } from "./log.js";
import { homeDir } from "./state.js";
import { runTool } from "./tool.js";
import { version } from "./version.js";

// The installers `setup` calls (decision 0002), pinned like AXe and Maestro.
const addMcp = "add-mcp@2.6.1";
const skillsCli = "skills@1.7.6";

export type SetupResult = {
  verdict: "planned" | "done" | "failed";
  reason?: string;
  agents: { id: AgentId; config: string; backup?: string }[];
  // Each command `setup` runs, in order, as the user would type it.
  steps: string[];
  // Cleanup hooks `setup` adds to each agent's config.
  hooks?: {
    id: AgentId;
    config: string;
    events: string[];
    command: string;
    backup?: string;
  }[];
  // The AXe release `setup` installs before those steps, and where. Only on
  // macOS without AXe: the iOS simulator's device tool (decisions 0005, 0009).
  axe?: typeof axePin & { dir: string };
  // Agents to restart so they load the new servers.
  restart?: AgentId[];
  // What this machine still lacks, checked when setup is done.
  doctor?: DoctorResult;
};

export type SetupOptions = {
  apply?: boolean;
  // The project setup is for. Default: the working directory.
  dir?: string;
  // Only these agents. Default: every agent found.
  only?: string[];
};

export type SetupDeps = {
  run: (command: string, args: string[]) => Promise<void>;
  platform: NodeJS.Platform;
  axe: typeof axePin;
};

// Each installer downloads its package on first use, so it gets 5 minutes.
const installSeconds = 300;

const realDeps: SetupDeps = {
  run: async (command, args) => {
    const installer = args.find((a) => /^(add-mcp|skills)@/.test(a)) ?? command;
    await runTool(installer, command, args, installSeconds);
  },
  platform: process.platform,
  axe: axePin,
};

// Downloads the pinned archive, checks its SHA-256, unpacks it next to its
// final folder, runs it, and only then moves it there, so a failed install
// leaves nothing that `detectEnvironment` would find.
async function installAxe(
  axe: NonNullable<SetupResult["axe"]>,
  run: SetupDeps["run"],
): Promise<void> {
  const archive = `${axe.dir}.tar.gz`;
  const partial = `${axe.dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  try {
    await run("curl", ["-fsSL", "--retry", "3", "-o", archive, axe.url]);
    const sha = createHash("sha256")
      .update(readFileSync(archive))
      .digest("hex");
    if (sha !== axe.sha256) {
      throw new Error(`AXe's archive has SHA-256 ${sha}, not ${axe.sha256}.`);
    }
    await run("tar", ["-xzf", archive, "-C", partial]);
    const bin = join(partial, "axe");
    const { stdout } = await runTool("axe --version", bin, ["--version"], 60);
    if (!stdout.split("\n").includes(axe.version)) {
      throw new Error(`AXe printed ${firstLine(stdout)}, not ${axe.version}.`);
    }
    rmSync(axe.dir, { recursive: true, force: true });
    renameSync(partial, axe.dir);
  } finally {
    rmSync(archive, { force: true });
    rmSync(partial, { recursive: true, force: true });
  }
}

// The package root: the skill's source, and where EMD runs from.
const skillSource = () => fileURLToPath(new URL("../../", import.meta.url));

// From an installed package (npx's cache included), the server is this exact
// version through npx, so it stays the version of the skill that setup copies
// (decision 0011). From a clone, it is the clone's build.
const emdBin = () =>
  skillSource().split(sep).includes("node_modules")
    ? `npx -y emd-agents@${version()}`
    : `${process.execPath} ${fileURLToPath(new URL("../bin.js", import.meta.url))}`;
const emdServer = () => `${emdBin()} mcp`;

// Claude Code's CLI lets one stdio tool call run for hours, so EMD waits up to
// this long per call there and an agent polls less (#223). Codex and Cursor
// stop a call at 60 s by default and keep EMD's short waits.
const longWaitSeconds = 100;

function commands(ids: AgentId[]): [string, string[]][] {
  const to = (some: AgentId[]) => some.flatMap((id) => ["-a", id]);
  const add = (some: AgentId[], env: string[] = []): [string, string[]] => [
    "npx",
    ["-y", addMcp, emdServer(), "-n", "emd", "-g", ...to(some), ...env, "-y"],
  ];
  const long = ids.filter((id) => id === "claude-code");
  const short = ids.filter((id) => id !== "claude-code");
  return [
    ...(long.length > 0
      ? [add(long, ["--env", `EMD_WAIT_SECONDS=${longWaitSeconds}`])]
      : []),
    ...(short.length > 0 ? [add(short)] : []),
    ["npx", ["-y", skillsCli, "add", skillSource(), "-g", ...to(ids), "-y"]],
  ];
}

const shown = ([command, args]: [string, string[]]) =>
  [command, ...args.map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(" ");

// A JSON config that doesn't parse stops setup before any write.
function unreadable(path: string): boolean {
  if (!path.endsWith(".json") || !existsSync(path)) return false;
  try {
    JSON.parse(readFileSync(path, "utf8"));
    return false;
  } catch {
    return true;
  }
}

// Whether an agent has EMD's server, read back from its config.
function registered(path: string): boolean {
  if (!existsSync(path)) return false;
  const text = readFileSync(path, "utf8");
  return path.endsWith(".toml")
    ? text.includes("[mcp_servers.emd]")
    : Boolean(JSON.parse(text).mcpServers?.emd);
}

export async function setup(
  options: SetupOptions = {},
  deps: SetupDeps = realDeps,
): Promise<SetupResult> {
  const home = homedir();
  const found = agents.filter((a) => existsSync(join(home, a.dir)));
  const unknown = (options.only ?? []).filter(
    (id) => !agents.some((a) => a.id === id),
  );
  if (unknown.length > 0) {
    return {
      verdict: "failed",
      reason: `Unknown agent: ${unknown.join(", ")}. Supported: ${agents.map((a) => a.id).join(", ")}.`,
      agents: [],
      steps: [],
    };
  }
  const picked = options.only
    ? found.filter((a) => options.only?.includes(a.id))
    : found;
  const listed = picked.map((a) => ({
    id: a.id,
    config: join(home, a.config),
  }));
  if (picked.length === 0) {
    return {
      verdict: "failed",
      reason: "No supported agent found (Claude Code, Codex or Cursor).",
      agents: [],
      steps: [],
    };
  }
  const steps = commands(picked.map((a) => a.id));
  const hookCommand = `${emdBin()} gc --apply --hook`;
  const hooks = picked.map((a) => ({
    id: a.id,
    config: join(home, a.hookConfig),
    events: [...a.events],
    command: hookCommand,
  }));
  // AXe is for iOS: a Mac gets it unless the project here targets only
  // Android, which needs nothing installed (adb comes with the SDK).
  const detected = await detect(options.dir).catch(() => undefined);
  const iosOff =
    detected?.verdict === "detected" &&
    detected.platforms !== undefined &&
    !detected.platforms.includes("ios");
  const axe =
    deps.platform === "darwin" && !iosOff && !(await detectEnvironment()).axe
      ? { ...deps.axe, dir: axeDir() }
      : undefined;
  const plan = {
    agents: listed,
    steps: steps.map(shown),
    hooks,
    ...(axe && { axe }),
  };
  const broken = [
    ...listed.map((a) => a.config),
    ...hooks.map((h) => h.config),
  ].filter(unreadable);
  if (broken.length > 0) {
    return {
      verdict: "failed",
      reason: `Not valid JSON, so nothing was changed: ${broken.join(", ")}.`,
      ...plan,
    };
  }
  if (!options.apply) return { verdict: "planned", ...plan };

  // AXe first: if it fails, no agent config has changed.
  if (axe) {
    try {
      await installAxe(axe, deps.run);
    } catch (error) {
      return {
        verdict: "failed",
        reason: `AXe was not installed: ${firstLine(error)}`,
        ...plan,
      };
    }
  }

  // Back up each config that exists, then change it.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backups = join(homeDir(), "backups", stamp);
  const withBackup = <T extends { id: AgentId; config: string }>(item: T) => {
    if (!existsSync(item.config)) return item;
    const backup = join(backups, item.id, item.config.split(sep).at(-1) ?? "");
    mkdirSync(dirname(backup), { recursive: true });
    copyFileSync(item.config, backup);
    return { ...item, backup };
  };
  const withBackups = listed.map(withBackup);
  const hooksWithBackups = hooks.map(withBackup);
  try {
    for (const [command, args] of steps) await deps.run(command, args);
    for (const agent of picked) installCleanupHook(agent, home, hookCommand);
  } catch (error) {
    return {
      verdict: "failed",
      reason: `${firstLine(error)} Backups: ${backups}.`,
      ...plan,
      agents: withBackups,
      hooks: hooksWithBackups,
    };
  }
  const skill = [".agents", ".claude"].some((dir) =>
    existsSync(join(home, dir, "skills", "emd", "SKILL.md")),
  );
  const missing = listed
    .filter((a) => !registered(a.config))
    .map((a) => a.id as string)
    .concat(
      picked
        .filter((a) => !hasCleanupHook(a, home))
        .map((a) => `${a.id} cleanup hook`),
    )
    .concat(skill ? [] : ["the skill"]);
  if (missing.length > 0) {
    return {
      verdict: "failed",
      reason: `Not in place after setup: ${missing.join(", ")}. Backups: ${backups}.`,
      ...plan,
      agents: withBackups,
      hooks: hooksWithBackups,
    };
  }
  return {
    verdict: "done",
    ...plan,
    agents: withBackups,
    hooks: hooksWithBackups,
    restart: listed.map((a) => a.id),
    doctor: await doctor({ dir: options.dir }),
  };
}
