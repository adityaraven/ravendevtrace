import fs from "node:fs";
import path from "node:path";

/** The command Claude Code runs for every hook event. */
export const HOOK_COMMAND = "ravendevtrace hook claude-code";
/** The command Gemini CLI runs for every hook event. */
export const GEMINI_HOOK_COMMAND = "ravendevtrace hook gemini-cli";

export interface InstallResult {
  ok: boolean;
  path?: string;
  message: string;
}

interface InstallerSpec {
  /** Directory under the project root, e.g. `.claude`. */
  dir: string;
  /** Command string identifying our hooks. */
  command: string;
  /** Events that take a tool matcher (regex/"*"). */
  toolEvents: readonly string[];
  /** Events without a matcher. */
  otherEvents: readonly string[];
  /** Substring that marks an existing hook entry as ours. */
  marker: string;
  /** Message returned on success. */
  message: string;
}

function hasOurHook(entry: any, marker: string): boolean {
  if (!entry || typeof entry !== "object") return false;
  const inner = Array.isArray(entry.hooks) ? entry.hooks : [];
  return inner.some((h: any) => h && typeof h.command === "string" && h.command.includes(marker));
}

/**
 * Merge hook entries into `<cwd>/<dir>/settings.json`.
 * Preserves every existing key and existing hook; never duplicates our entries.
 */
function installHooks(cwd: string, spec: InstallerSpec): InstallResult {
  const dir = path.join(cwd, spec.dir);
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
    if (!list.some((e: any) => hasOurHook(e, spec.marker))) {
      const entry: any = {};
      if (matcher !== undefined) entry.matcher = matcher;
      entry.hooks = [{ type: "command", command: spec.command }];
      list.push(entry);
    }
    cfg.hooks[eventName] = list;
  };

  for (const ev of spec.toolEvents) add(ev, "*");
  for (const ev of spec.otherEvents) add(ev, undefined);

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { ok: true, path: file, message: spec.message };
}

/** Merge RavenDevTrace hook entries into `<cwd>/.claude/settings.json`. */
export function installClaudeCodeHooks(cwd: string): InstallResult {
  return installHooks(cwd, {
    dir: ".claude",
    command: HOOK_COMMAND,
    toolEvents: ["PreToolUse", "PostToolUse"],
    otherEvents: ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"],
    marker: "hook claude-code",
    message: "Installed Claude Code hooks in .claude/settings.json",
  });
}

/** Merge RavenDevTrace hook entries into `<cwd>/.gemini/settings.json`. */
export function installGeminiHooks(cwd: string): InstallResult {
  return installHooks(cwd, {
    dir: ".gemini",
    command: GEMINI_HOOK_COMMAND,
    toolEvents: ["BeforeTool", "AfterTool"],
    otherEvents: ["SessionStart", "BeforeAgent", "AfterAgent", "SessionEnd"],
    marker: "hook gemini-cli",
    message: "Installed Gemini CLI hooks in .gemini/settings.json",
  });
}
