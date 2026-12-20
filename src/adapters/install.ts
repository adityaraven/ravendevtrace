import fs from "node:fs";
import path from "node:path";

/** The command Claude Code runs for every hook event. */
export const HOOK_COMMAND = "ravendevtrace hook claude-code";

const TOOL_EVENTS = ["PreToolUse", "PostToolUse"] as const;
const OTHER_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"] as const;

export interface InstallResult {
  ok: boolean;
  path?: string;
  message: string;
}

function hasOurHook(entry: any): boolean {
  if (!entry || typeof entry !== "object") return false;
  const inner = Array.isArray(entry.hooks) ? entry.hooks : [];
  return inner.some((h: any) => h && typeof h.command === "string" && h.command.includes("hook claude-code"));
}

/**
 * Merge DevTrace hook entries into `<cwd>/.claude/settings.json`.
 * Preserves every existing key and existing hook; never duplicates our entries.
 */
export function installClaudeCodeHooks(cwd: string): InstallResult {
  const dir = path.join(cwd, ".claude");
  const file = path.join(dir, "settings.json");

  let cfg: any = {};
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, path: file, message: "settings.json is not a JSON object; leaving it untouched." };
      }
      cfg = parsed;
    } catch {
      return { ok: false, path: file, message: "settings.json is not valid JSON; leaving it untouched." };
    }
  }

  if (cfg.hooks === undefined) cfg.hooks = {};
  if (cfg.hooks === null || typeof cfg.hooks !== "object" || Array.isArray(cfg.hooks)) {
    return { ok: false, path: file, message: "settings.json `hooks` is not an object; leaving it untouched." };
  }

  const add = (eventName: string, matcher: string | undefined) => {
    const list = Array.isArray(cfg.hooks[eventName]) ? cfg.hooks[eventName] : [];
    if (!list.some(hasOurHook)) {
      const entry: any = {};
      if (matcher !== undefined) entry.matcher = matcher;
      entry.hooks = [{ type: "command", command: HOOK_COMMAND }];
      list.push(entry);
    }
    cfg.hooks[eventName] = list;
  };

  for (const ev of TOOL_EVENTS) add(ev, "*");
  for (const ev of OTHER_EVENTS) add(ev, undefined);

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { ok: true, path: file, message: "Installed Claude Code hooks in .claude/settings.json" };
}
