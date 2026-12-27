import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { join, relative } from "node:path";
import type { Platform } from "./adapter.js";
import { now, readJob, update, write } from "./jobstore.js";
import { type LaunchOptions, launch, stopEarlierServer } from "./launch.js";
import { stopCaptures } from "./logs.js";
import { lockfiles } from "./project.js";
import type { CheckResult, LaunchResult } from "./result.js";
import { stateDir } from "./state.js";
import { runTool } from "./tool.js";

type BaseOut = NonNullable<CheckResult["base"]>;
type Change = {
  jobId: string;
  root: string;
  logDir: string;
  platform: Platform;
};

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

const readBuf = (p: string) =>
  fs.existsSync(p) ? fs.readFileSync(p) : undefined;

const diffLock = (a: string, b: string) =>
  lockfiles.find(([f]) => {
    const [x, y] = [readBuf(join(a, f)), readBuf(join(b, f))];
    return Boolean(x || y) && (!x || !y || Buffer.compare(x, y) !== 0);
  })?.[0];

const linkMods = (from: string, to: string) => {
  const [src, dst] = [join(from, "node_modules"), join(to, "node_modules")];
  if (fs.existsSync(src) && !fs.existsSync(dst))
    fs.symlinkSync(src, dst, "dir");
};

async function launchBase(
  dir: string,
  ownerRoot: string,
  platform: Platform,
  report: (step: string) => void,
): Promise<{ jobId: string; result: LaunchResult }> {
  const [id, at] = [randomBytes(4).toString("hex"), now()];
  const input = { dir, platform, ownerRoot };
  const result = await launch(input, (s) => report(`base: ${s}`));
  const status =
    result.verdict === "launched"
      ? ("succeeded" as const)
      : ("failed" as const);
  const job = { id, kind: "launch" as const, input, status, pid: process.pid };
  write({ ...job, createdAt: at, startedAt: at, finishedAt: now(), result });
  return { jobId: id, result };
}

async function restoreChange(c: Change, report: (step: string) => void) {
  const prev = readJob(c.jobId);
  const input = prev?.kind === "launch" ? (prev.input as LaunchOptions) : {};
  const opts = {
    ...input,
    dir: c.root,
    platform: c.platform,
    logDir: c.logDir,
    ownerRoot: undefined,
  };
  const res = await launch(opts, (s) => report(`restore: ${s}`));
  if (res.verdict !== "launched")
    return res.reason ?? "Could not restore the change run.";
  update(c.jobId, { result: res });
  return undefined;
}

export async function checkBase(
  change: Change,
  opts: { base?: string; baseJobId?: string },
  report: (step: string) => void,
  evalJob: (jobId: string) => Promise<CheckResult>,
): Promise<BaseOut | { error: string }> {
  const at = Date.now();
  const out = (
    verdict: BaseOut["verdict"],
    meta: Partial<BaseOut>,
    reason?: string,
  ): BaseOut => ({
    ...meta,
    verdict,
    changeVerdict: "passed",
    ...(reason && { reason }),
    seconds: Math.round((Date.now() - at) / 100) / 10,
  });
  const done = (r: CheckResult, meta: Partial<BaseOut>) =>
    out(
      r.verdict === "passed" || r.verdict === "failed" ? r.verdict : "error",
      meta,
      r.reason,
    );
  if (opts.baseJobId)
    return done(await evalJob(opts.baseJobId), { jobId: opts.baseJobId });
  const { root, platform } = change;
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
    const usesNode =
      fs.existsSync(join(root, "package.json")) ||
      fs.existsSync(join(appDir, "package.json"));
    if (usesNode) {
      const lock =
        diffLock(root, appDir) ??
        (t.appRel ? diffLock(t.repoRoot, dir) : undefined);
      if (lock) {
        const msg = `${lock} differs between base (${t.short}) and change, so node_modules cannot be reused.`;
        return out("not_comparable", { commit: t.short }, msg);
      }
      linkMods(root, appDir);
      if (t.appRel) linkMods(t.repoRoot, dir);
    }
    const { jobId, result } = await launchBase(appDir, root, platform, report);
    let baseOut: BaseOut;
    let restoreErr: string | undefined;
    try {
      if (result.verdict !== "launched") {
        baseOut = out(
          "error",
          { commit: t.short },
          result.reason ?? "Base launch failed.",
        );
      } else {
        const b = result.build?.action;
        const meta = { commit: t.short, jobId, ...(b && { buildAction: b }) };
        baseOut = done(await evalJob(jobId), meta);
      }
    } finally {
      if (result.metro) await stopEarlierServer(appDir, result.metro.port);
      await stopCaptures(appDir);
      restoreErr = await restoreChange(change, report);
    }
    return restoreErr
      ? {
          error: `Change run could not be restored after base check: ${restoreErr}`,
        }
      : baseOut;
  } finally {
    const rm = ["worktree", "remove", "--force", dir];
    if ((await git(t.repoRoot, rm)) === undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
      await git(t.repoRoot, ["worktree", "prune"]);
    }
  }
}
