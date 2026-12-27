import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type KeyedLedger, worktreeKey } from "./owned.js";

export type AgentId = "claude-code" | "codex" | "cursor";

// Supported agents (vision.md), each found by its home folder.
export const agents = (
  [
    ["claude-code", ".claude", ".claude.json", "settings.json", "SessionEnd"],
    ["codex", ".codex", ".codex/config.toml", "hooks.json", "SessionEnd"],
    ["cursor", ".cursor", ".cursor/mcp.json", "hooks.json", "sessionEnd"],
  ] as const
).map(([id, dir, config, hook, event]) => ({
  id,
  dir,
  config,
  hookConfig: `${dir}/${hook}`,
  event,
  cursor: id === "cursor",
}));

type AgentSpec = (typeof agents)[number];
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isGc = (c: unknown): boolean =>
  typeof c === "string" &&
  /\b(?:emd|emd-agents(?:@[^\s]+)?|bin\.js)\s+gc\b/.test(c) &&
  c.includes("--apply");
const hooksIn = (list: unknown, cursor: boolean): Obj[] =>
  !Array.isArray(list)
    ? []
    : cursor
      ? list.filter(isObj)
      : list.flatMap((g) =>
          isObj(g) && Array.isArray(g.hooks) ? g.hooks.filter(isObj) : [],
        );

const readJson = (p: string) => JSON.parse(fs.readFileSync(p, "utf8"));

export function hasCleanupHook(a: AgentSpec, home: string): boolean {
  try {
    const d = readJson(join(home, a.hookConfig));
    return (
      isObj(d) &&
      isObj(d.hooks) &&
      hooksIn(d.hooks[a.event], a.cursor).some((x) => isGc(x.command))
    );
  } catch {
    return false;
  }
}

export function installCleanupHook(a: AgentSpec, home: string, cmd: string) {
  const path = join(home, a.hookConfig);
  const raw = fs.existsSync(path) ? readJson(path) : {};
  const data: Obj = isObj(raw) ? raw : {};
  if (a.cursor && data.version === undefined) data.version = 1;
  const hooks: Obj = isObj(data.hooks) ? { ...data.hooks } : {};
  const cur = hooks[a.event];
  const list = Array.isArray(cur) ? [...cur] : [];
  const hit = hooksIn(list, a.cursor).find((x) => isGc(x.command));
  const item = a.cursor
    ? { command: cmd }
    : { hooks: [{ type: "command", command: cmd }] };
  if (hit) hit.command = cmd;
  else list.push(item);
  hooks[a.event] = list;
  fs.mkdirSync(dirname(path), { recursive: true });
  const out = `${JSON.stringify({ ...data, hooks }, null, 2)}\n`;
  fs.writeFileSync(`${path}.tmp`, out);
  fs.renameSync(`${path}.tmp`, path);
}

export function hookWorktrees(raw: string): string[] {
  try {
    const d = JSON.parse(raw);
    if (!isObj(d) || d.reason === "clear") return [];
    const one = d.worktree_path || d.cwd;
    if (typeof one === "string") return [one];
    const roots = Array.isArray(d.workspace_roots) ? d.workspace_roots : [];
    return roots.filter((r): r is string => typeof r === "string" && r !== "");
  } catch {
    return [];
  }
}

export function matchesWorktree(ledger: KeyedLedger, wt: string): boolean {
  const real = (p: string) =>
    fs.existsSync(p) ? fs.realpathSync(p) : resolve(p);
  const target = real(wt);
  const rel = relative(target, real(ledger.root));
  if (ledger.key === worktreeKey(target) || rel === "") return true;
  if (rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  return (
    !parts.includes(".git") &&
    !parts.includes(".claude") &&
    !parts.some((_, i) =>
      fs.existsSync(join(target, ...parts.slice(0, i + 1), ".git")),
    )
  );
}

export function cleanupHookCheck() {
  const home = homedir();
  const found = agents.filter((a) => fs.existsSync(join(home, a.dir)));
  if (!found.length) return undefined;
  const ok = found.filter((a) => hasCleanupHook(a, home)).map((a) => a.id);
  const miss = found.filter((a) => !hasCleanupHook(a, home)).map((a) => a.id);
  const detail = !miss.length
    ? ok.join(", ")
    : `${ok.length ? `installed: ${ok.join(", ")}; ` : ""}missing: ${miss.join(", ")}`;
  return !miss.length
    ? { name: "cleanup hook", status: "ok" as const, detail }
    : {
        name: "cleanup hook",
        status: "missing" as const,
        detail,
        fix: "Run `emd setup`.",
      };
}
