import * as fs from "node:fs";
import { dirname, join } from "node:path";

export type AgentId = "claude-code" | "codex" | "cursor";

// Supported agents (vision.md), each found by its home folder.
export const agents = [
  {
    id: "claude-code",
    dir: ".claude",
    config: ".claude.json",
    hookConfig: ".claude/settings.json",
    events: ["WorktreeRemove", "SessionEnd"],
    cursor: false,
  },
  {
    id: "codex",
    dir: ".codex",
    config: ".codex/config.toml",
    hookConfig: ".codex/hooks.json",
    events: ["SessionEnd"],
    cursor: false,
  },
  {
    id: "cursor",
    dir: ".cursor",
    config: ".cursor/mcp.json",
    hookConfig: ".cursor/hooks.json",
    events: ["sessionEnd"],
    cursor: true,
  },
] as const;

type AgentSpec = (typeof agents)[number];
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isGc = (c: unknown): boolean =>
  typeof c === "string" &&
  /\b(?:emd|emd-agents(?:@[^\s]+)?|bin\.js)\s+gc\b/.test(c) &&
  c.includes("--apply");

const hooksIn = (list: unknown, cursor: boolean): Obj[] => {
  if (!Array.isArray(list)) return [];
  if (cursor) return list.filter(isObj);
  return list.flatMap((g) =>
    isObj(g) && Array.isArray(g.hooks) ? g.hooks.filter(isObj) : [],
  );
};

export function hasCleanupHook(a: AgentSpec, home: string): boolean {
  try {
    const d = JSON.parse(fs.readFileSync(join(home, a.hookConfig), "utf8"));
    const h = isObj(d) && isObj(d.hooks) ? d.hooks : undefined;
    return Boolean(
      h &&
        a.events.every((e) =>
          hooksIn(h[e], a.cursor).some((x) => isGc(x.command)),
        ),
    );
  } catch {
    return false;
  }
}

export function installCleanupHook(a: AgentSpec, home: string, cmd: string) {
  const path = join(home, a.hookConfig);
  const raw = fs.existsSync(path)
    ? JSON.parse(fs.readFileSync(path, "utf8"))
    : {};
  const data: Obj = isObj(raw) ? raw : {};
  if (a.cursor && data.version === undefined) data.version = 1;
  const hooks: Obj = isObj(data.hooks) ? { ...data.hooks } : {};
  for (const e of a.events) {
    const list = Array.isArray(hooks[e]) ? [...hooks[e]] : [];
    const hit = hooksIn(list, a.cursor).find((x) => isGc(x.command));
    const entry = a.cursor
      ? { command: cmd }
      : { hooks: [{ type: "command", command: cmd }] };
    if (hit) hit.command = cmd;
    else list.push(entry);
    hooks[e] = list;
  }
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
    return roots.filter(
      (r): r is string => typeof r === "string" && r.length > 0,
    );
  } catch {
    return [];
  }
}
