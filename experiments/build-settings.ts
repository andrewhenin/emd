import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildTiming } from "../src/core/log.ts";

const target = process.argv[2] ?? "fixture";
const runs = Number(process.argv[3] ?? 3);
const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), `emd-bench-${target}-`));

const run = (
  cmd: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
) =>
  execFileSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: "inherit",
  });

function pickSim(): string {
  const raw = execFileSync(
    "xcrun",
    ["simctl", "list", "devices", "available", "--json"],
    {
      encoding: "utf8",
    },
  );
  const devs = Object.values(
    JSON.parse(raw).devices as Record<string, { name: string; udid: string }[]>,
  ).flat();
  const iphone = devs.find((d) => d.name.startsWith("iPhone"));
  if (!iphone) throw new Error("No available iPhone simulator");
  return iphone.udid;
}

function findWorkspace(iosDir: string) {
  const xcworkspace = readdirSync(iosDir).find((f) =>
    f.endsWith(".xcworkspace"),
  );
  if (!xcworkspace) throw new Error(`No .xcworkspace in ${iosDir}`);
  const ws = join(iosDir, xcworkspace);
  const info = JSON.parse(
    execFileSync("xcodebuild", ["-list", "-json", "-workspace", ws], {
      encoding: "utf8",
    }),
  );
  const scheme =
    (info.workspace.schemes as string[]).find((s) => !s.startsWith("Pods-")) ??
    info.workspace.schemes[0];
  return { ws, scheme };
}

function xcodebuild(
  ws: string,
  scheme: string,
  dd: string,
  sim: string,
  extra: string[],
  env?: NodeJS.ProcessEnv,
) {
  const res = spawnSync(
    "xcodebuild",
    [
      "-workspace",
      ws,
      "-scheme",
      scheme,
      "-configuration",
      "Debug",
      "-destination",
      `id=${sim}`,
      "-derivedDataPath",
      dd,
      "-showBuildTimingSummary",
      "-ShowBuildOperationDuration=YES",
      ...extra,
      "build",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...env },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  if (res.status !== 0) {
    console.error(
      out
        .split("\n")
        .filter((l) => /error:|BUILD FAILED/.test(l))
        .slice(-20)
        .join("\n"),
    );
    throw new Error(`xcodebuild failed (${res.status})`);
  }
  const timing = buildTiming(out, 20);
  const compile = (timing?.slowest ?? [])
    .filter((s) => /^(CompileC|SwiftCompile|CompileSwiftSources)$/.test(s.step))
    .reduce((sum, s) => sum + s.seconds, 0);
  return { seconds: timing?.seconds ?? 0, compile };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};

const appDir = join(work, "app");
const sim = pickSim();
if (target === "fixture") {
  cpSync(join(root, "fixtures/expo"), appDir, { recursive: true });
  run("npm", ["ci", "--no-audit", "--no-fund"], appDir);
  run(
    "npx",
    ["expo", "prebuild", "--platform", "ios", "--non-interactive"],
    appDir,
  );
  run("pod", ["install"], join(appDir, "ios"));
} else {
  run(
    "git",
    [
      "clone",
      "--depth",
      "1",
      "--filter=blob:none",
      "--sparse",
      "https://github.com/expo/examples.git",
      appDir,
    ],
    work,
  );
  run("git", ["sparse-checkout", "set", "with-skia"], appDir);
  run("npm", ["install", "--no-audit", "--no-fund"], join(appDir, "with-skia"));
  run(
    "npx",
    ["expo", "prebuild", "--platform", "ios", "--non-interactive"],
    join(appDir, "with-skia"),
  );
  run("pod", ["install"], join(appDir, "with-skia", "ios"));
}

const projDir = target === "fixture" ? appDir : join(appDir, "with-skia");
const iosDir = join(projDir, "ios");
const { ws, scheme } = findWorkspace(iosDir);
const dd = join(work, "dd");
const ddBackup = join(work, "dd-primed");

if (target === "fixture") {
  xcodebuild(ws, scheme, dd, sim, []);
  cpSync(dd, ddBackup, { recursive: true });
  run("npm", ["install", "--no-audit", "--no-fund", "expo-haptics"], projDir);
  run("pod", ["install"], iosDir);
}

const resetDd = () => {
  rmSync(dd, { recursive: true, force: true });
  if (target === "fixture") cpSync(ddBackup, dd, { recursive: true });
};

const levers: { name: string; extra: string[]; ccache?: boolean }[] = [
  { name: "(a) no change", extra: [] },
  {
    name: "(b) COMPILATION_CACHE_ENABLE_CACHING=YES",
    extra: ["COMPILATION_CACHE_ENABLE_CACHING=YES"],
  },
  {
    name: "(c) DEBUG_INFORMATION_FORMAT=dwarf",
    extra: ["DEBUG_INFORMATION_FORMAT=dwarf"],
  },
  { name: "(d) ccache (USE_CCACHE=1)", extra: [], ccache: true },
];

let baseMed = 0;
for (const lever of levers) {
  const times: number[] = [];
  if (lever.ccache) {
    run("pod", ["install"], iosDir, { USE_CCACHE: "1" });
    resetDd();
    xcodebuild(ws, scheme, dd, sim, [], { USE_CCACHE: "1" }); // warm ccache
  }
  for (let i = 0; i < runs; i++) {
    resetDd();
    const r = xcodebuild(
      ws,
      scheme,
      dd,
      sim,
      lever.extra,
      lever.ccache ? { USE_CCACHE: "1" } : undefined,
    );
    times.push(Number(r.seconds.toFixed(1)));
  }
  const med = median(times);
  if (baseMed === 0) baseMed = med;
  const save = (((baseMed - med) / baseMed) * 100).toFixed(1);
  console.log(
    `${lever.name}: [${times.join(", ")}] median=${med}s saving=${save}%`,
  );
}
rmSync(work, { recursive: true, force: true });
