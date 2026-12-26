import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { join, relative } from "node:path";
import type { Platform } from "./adapter.js";
import { now, write } from "./jobstore.js";
import { launch, stopEarlierServer } from "./launch.js";
import { stopCaptures } from "./logs.js";
import type { CheckResult, LaunchResult } from "./result.js";
import { stateDir } from "./state.js";
import { runTool } from "./tool.js";

export type BaseLaunch = (
  dir: string,
  ownerRoot: string,
  platform: Platform,
  report: (step: string) => void,
) => Promise<{ jobId: string; result: LaunchResult }>;
export type BaseStop = (dir: string, result: LaunchResult) => Promise<void>;
type BaseOut = NonNullable<CheckResult["base"]>;

const git = (cwd: string, args: string[], timeout = 60) =>
  runTool("git", "git", ["-C", cwd, ...args], timeout)
    .then((r) => r.stdout.trim())
    .catch(() => undefined);

export async function resolveBaseCommit(root: string, ref?: string) {
  const top = await git(root, ["rev-parse", "--show-toplevel"]);
  if (!top) return { reason: "Not a git repository, so no base commit." };
  const repoRoot = fs.realpathSync(top);
  const appRel = relative(repoRoot, fs.realpathSync(root));
  const ok = (commit: string) => ({
    commit,
    short: commit.slice(0, 7),
    repoRoot,
    appRel,
  });
  const rev = (r: string) =>
    git(repoRoot, ["rev-parse", "--verify", `${r}^{commit}`]);
  if (ref && ref !== "auto") {
    const c = await rev(ref);
    return c ? ok(c) : { reason: `Unknown base commit "${ref}".` };
  }
  const head = await rev("HEAD");
  if (!head) return { reason: "Repository has no commits yet." };
  for (const name of ["@{upstream}", "origin/HEAD", "main", "master"]) {
    const mb = await git(repoRoot, ["merge-base", "HEAD", name]);
    if (mb && mb !== head) return ok(mb);
  }
  return ok(head);
}

const linkMods = (from: string, to: string) => {
  const [src, dst] = [join(from, "node_modules"), join(to, "node_modules")];
  if (fs.existsSync(src) && !fs.existsSync(dst))
    fs.symlinkSync(src, dst, "dir");
};

const defaultLaunch: BaseLaunch = async (dir, ownerRoot, platform, report) => {
  const [id, at] = [randomBytes(4).toString("hex"), now()];
  const input = { dir, platform, ownerRoot };
  const result = await launch(input, (s) => report(`base: ${s}`));
  const ok = result.verdict === "launched";
  const status = ok ? ("succeeded" as const) : ("failed" as const);
  const job = { id, kind: "launch" as const, input, status, pid: process.pid };
  write({ ...job, createdAt: at, startedAt: at, finishedAt: now(), result });
  return { jobId: id, result };
};

export async function checkBase(
  root: string,
  platform: Platform,
  opts: { base?: string; baseJobId?: string },
  hooks: { launchBase?: BaseLaunch; stopBaseRun?: BaseStop },
  report: (step: string) => void,
  evalJob: (jobId: string) => Promise<CheckResult>,
): Promise<BaseOut | { error: string }> {
  const at = Date.now();
  const done = (r: CheckResult, meta: Partial<BaseOut>): BaseOut => {
    const v = r.verdict;
    const verdict = v === "passed" || v === "failed" ? v : "error";
    const seconds = Math.round((Date.now() - at) / 100) / 10;
    const reason = r.reason ? { reason: r.reason } : {};
    return { ...meta, verdict, changeVerdict: "passed", ...reason, seconds };
  };
  if (opts.baseJobId) {
    return done(await evalJob(opts.baseJobId), { jobId: opts.baseJobId });
  }
  const t = await resolveBaseCommit(root, opts.base);
  if ("reason" in t) return { error: t.reason };
  fs.mkdirSync(stateDir(), { recursive: true });
  const dir = fs.mkdtempSync(join(stateDir(), "base-"));
  try {
    const add = ["worktree", "add", "--detach", dir, t.commit];
    if ((await git(t.repoRoot, add, 120)) === undefined) {
      return { error: `Could not check out base commit ${t.short}.` };
    }
    const appDir = t.appRel ? join(dir, t.appRel) : dir;
    linkMods(root, appDir);
    if (t.appRel) linkMods(t.repoRoot, dir);
    const runLaunch = hooks.launchBase ?? defaultLaunch;
    const { jobId, result } = await runLaunch(appDir, root, platform, report);
    try {
      if (result.verdict !== "launched") {
        const reason = result.reason ?? "Base launch failed.";
        return done({ verdict: "error", reason }, { commit: t.short });
      }
      const b = result.build?.action;
      const meta = { commit: t.short, jobId, ...(b && { buildAction: b }) };
      return done(await evalJob(jobId), meta);
    } finally {
      if (hooks.stopBaseRun) await hooks.stopBaseRun(appDir, result);
      else {
        if (result.metro) await stopEarlierServer(appDir, result.metro.port);
        await stopCaptures(appDir);
      }
    }
  } finally {
    const rm = ["worktree", "remove", "--force", dir];
    if ((await git(t.repoRoot, rm)) === undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
      await git(t.repoRoot, ["worktree", "prune"]);
    }
  }
}
