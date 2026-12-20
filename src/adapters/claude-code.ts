import fs from "node:fs";
import path from "node:path";
import {
  isInitialized,
  isPaused,
  ravendevtraceDir,
  readCurrentSession,
  writeCurrentSession,
  clearCurrentSession,
  sessionFile,
  metaFile,
} from "../store/project.js";
import { appendEvent } from "../store/chain.js";
import { looksLikeTestsPassClaim } from "../detectors/scope.js";
import type { EventInput } from "../schema/events.js";

export const AGENT = "claude-code";
const MAX_FIELD = 20_000;

function truncate(v: unknown): unknown {
  if (typeof v === "string" && v.length > MAX_FIELD) return v.slice(0, MAX_FIELD) + "…[truncated]";
  return v;
}

function safeSessionId(raw: unknown): string {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim().replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  }
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Per the Claude Code hooks reference, `tool_response` is a structured object
 * on success; for a failed call it is the error text as a string.
 */
function isErrorResponse(resp: unknown): boolean {
  if (resp == null) return false;
  if (typeof resp === "string") {
    return /^\s*(error|failed|enoent|eacces|permission denied)\b/i.test(resp);
  }
  if (typeof resp === "object") {
    const r = resp as Record<string, unknown>;
    if (r.is_error === true || r.isError === true) return true;
    if (typeof r.error === "string" && r.error.length > 0) return true;
  }
  return false;
}

/**
 * Bash tool responses carry `{stdout, stderr, interrupted, ...}` with no exit
 * code field in current versions; the exit code is surfaced at the top of the
 * merged output ("Exit code N"). Prefer an explicit numeric field if present.
 */
function exitCodeOf(resp: unknown): number | undefined {
  if (resp && typeof resp === "object") {
    const r = resp as Record<string, unknown>;
    for (const k of ["exitCode", "exit_code", "returnCode", "returncode", "code"]) {
      if (typeof r[k] === "number") return r[k] as number;
    }
    const out = typeof r.stdout === "string" ? r.stdout : typeof r.output === "string" ? r.output : "";
    const m = out.match(/(?:^|\n)\s*Exit code[:\s]+(\d+)/i);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** Additions/deletions from the structuredPatch returned by Write/Edit. */
function patchStats(resp: unknown): { additions?: number; deletions?: number } {
  if (resp && typeof resp === "object") {
    const patch = (resp as Record<string, unknown>).structuredPatch;
    if (Array.isArray(patch)) {
      let additions = 0;
      let deletions = 0;
      for (const h of patch) {
        const lines = h && typeof h === "object" ? (h as Record<string, unknown>).lines : undefined;
        if (!Array.isArray(lines)) continue;
        for (const l of lines) {
          if (typeof l !== "string") continue;
          if (l.startsWith("+")) additions++;
          else if (l.startsWith("-")) deletions++;
        }
      }
      return { additions, deletions };
    }
  }
  return {};
}

function filePathOf(input: Record<string, unknown>): string | undefined {
  if (typeof input.file_path === "string") return input.file_path;
  if (typeof input.path === "string") return input.path;
  return undefined;
}

function summarizeToolInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const p = filePathOf(input);
  if (p) out.path = p;
  if (typeof input.command === "string") out.cmd = truncate(input.command);
  if (typeof input.old_string === "string") out.oldLength = input.old_string.length;
  if (typeof input.new_string === "string") out.newLength = input.new_string.length;
  if (typeof input.content === "string") out.bytes = Buffer.byteLength(input.content, "utf8");
  if (typeof input.offset === "number") out.offset = input.offset;
  if (typeof input.limit === "number") out.limit = input.limit;
  return out;
}

/**
 * Map a Claude Code hook payload to DevTrace events.
 * Pure: does not touch disk. `SessionStart`, `Stop`, and `SessionEnd` are
 * handled by the caller (they touch the pointer/meta files, not the chain).
 */
export function mapHookPayload(payload: Record<string, unknown>, session: string): EventInput[] {
  const ev = typeof payload.hook_event_name === "string" ? payload.hook_event_name : "";
  const base = { agent: AGENT };

  switch (ev) {
    case "UserPromptSubmit": {
      const data: Record<string, unknown> = {
        ...base,
        prompt: truncate(typeof payload.prompt === "string" ? payload.prompt : ""),
        claudeSessionId: typeof payload.session_id === "string" ? payload.session_id : undefined,
        permissionMode: typeof payload.permission_mode === "string" ? payload.permission_mode : undefined,
        cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
      };
      return [{ session, type: "task.start", data }];
    }

    case "PreToolUse": {
      const tool = typeof payload.tool_name === "string" ? payload.tool_name : "unknown";
      const input = (payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {}) as Record<string, unknown>;
      return [
        {
          session,
          type: "tool.pre",
          data: {
            ...base,
            tool,
            ...summarizeToolInput(input),
            toolUseId: typeof payload.tool_use_id === "string" ? payload.tool_use_id : undefined,
          },
        },
      ];
    }

    case "PostToolUse": {
      const tool = typeof payload.tool_name === "string" ? payload.tool_name : "unknown";
      const input = (payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {}) as Record<string, unknown>;
      const resp = payload.tool_response;
      const ok = !isErrorResponse(resp);
      const summary = summarizeToolInput(input);
      const toolUseId = typeof payload.tool_use_id === "string" ? payload.tool_use_id : undefined;
      const durationMs = typeof payload.duration_ms === "number" ? payload.duration_ms : undefined;
      const p = filePathOf(input);

      const events: EventInput[] = [
        { session, type: "tool.post", data: { ...base, tool, ...summary, ok, toolUseId, durationMs } },
      ];
      if (!ok) return events;

      if (tool === "Write" && p) {
        events.push({
          session,
          type: "file.write",
          data: {
            ...base,
            path: p,
            bytes: typeof input.content === "string" ? Buffer.byteLength(input.content, "utf8") : undefined,
            content: typeof input.content === "string" ? truncate(input.content) : undefined,
            ...patchStats(resp),
          },
        });
      } else if ((tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") && p) {
        events.push({
          session,
          type: "file.write",
          data: {
            ...base,
            path: p,
            edit: true,
            content: typeof input.new_string === "string" ? truncate(input.new_string) : undefined,
            ...patchStats(resp),
          },
        });
      } else if (tool === "Read" && p) {
        events.push({ session, type: "file.read", data: { ...base, path: p, offset: input.offset, limit: input.limit } });
      } else if (tool === "Bash" && typeof input.command === "string") {
        const r = resp && typeof resp === "object" ? (resp as Record<string, unknown>) : {};
        events.push({
          session,
          type: "command.run",
          data: {
            ...base,
            cmd: truncate(input.command),
            // No exit-code line in the merged output means the command succeeded.
            exitCode: r.interrupted === true ? undefined : exitCodeOf(resp) ?? 0,
            interrupted: r.interrupted === true ? true : undefined,
          },
        });
      }
      return events;
    }

    default:
      return [];
  }
}

export interface HookResult {
  handled: boolean;
  recorded: number;
  session?: string;
  error?: string;
}

function logError(cwd: string, message: string): void {
  try {
    const dir = ravendevtraceDir(cwd);
    if (fs.existsSync(dir)) {
      fs.appendFileSync(path.join(dir, "error.log"), `${new Date().toISOString()} claude-code hook: ${message}\n`, "utf8");
    }
  } catch {
    /* swallow: fail-open */
  }
}

/**
 * Resolve the project root that owns `.ravendevtrace/`. Claude Code sets
 * CLAUDE_PROJECT_DIR to the session-start directory; payload.cwd follows the
 * agent and can change after `/cd` or entering a worktree.
 */
function resolveRoot(payload: Record<string, unknown>, defaultCwd: string): string {
  const envDir = process.env.CLAUDE_PROJECT_DIR;
  if (envDir && isInitialized(envDir)) return envDir;
  const payloadCwd = typeof payload.cwd === "string" && payload.cwd.length ? payload.cwd : undefined;
  if (payloadCwd && isInitialized(payloadCwd)) return payloadCwd;
  if (isInitialized(defaultCwd)) return defaultCwd;
  return payloadCwd ?? defaultCwd;
}

function readMeta(cwd: string, session: string): Record<string, unknown> {
  const f = metaFile(cwd, session);
  try {
    if (fs.existsSync(f)) {
      const m = JSON.parse(fs.readFileSync(f, "utf8"));
      if (m && typeof m === "object" && !Array.isArray(m)) return m as Record<string, unknown>;
    }
  } catch {
    /* ignore corrupt meta */
  }
  return {};
}

/**
 * Process one Claude Code hook payload from stdin. Never throws: a broken
 * DevTrace must never block the developer's agent.
 */
export function handleClaudeCodeHook(payload: Record<string, unknown>, defaultCwd: string): HookResult {
  const cwd = resolveRoot(payload, defaultCwd);

  try {
    if (!isInitialized(cwd)) return { handled: false, recorded: 0 };
    if (isPaused(cwd)) return { handled: false, recorded: 0 };

    const evName = typeof payload.hook_event_name === "string" ? payload.hook_event_name : "";
    const session = safeSessionId(payload.session_id);

    if (evName === "SessionStart") {
      const meta = {
        model: typeof payload.model === "string" ? payload.model : undefined,
        source: typeof payload.source === "string" ? payload.source : undefined,
        startedAt: new Date().toISOString(),
      };
      const f = metaFile(cwd, session);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(meta) + "\n", "utf8");
      return { handled: true, recorded: 0, session };
    }

    if (evName === "Stop" || evName === "SessionEnd") {
      // stop_hook_active means another stop hook forced the turn to continue;
      // the task is not over, so keep the pointer and record nothing.
      if (evName === "Stop" && payload.stop_hook_active === true) {
        return { handled: true, recorded: 0 };
      }
      const current = readCurrentSession(cwd);
      if (!current) return { handled: true, recorded: 0 };
      const data: Record<string, unknown> = {
        agent: AGENT,
        reason: evName === "SessionEnd" && typeof payload.reason === "string" ? payload.reason : evName === "Stop" ? "stop" : "session_end",
      };
      if (evName === "Stop" && typeof payload.last_assistant_message === "string") {
        data.lastMessage = truncate(payload.last_assistant_message);
        // A statement the model made about its own work — record it as an
        // explicit claim so the scope detector can check it against evidence.
        if (looksLikeTestsPassClaim(payload.last_assistant_message)) {
          appendEvent(sessionFile(cwd, current), {
            session: current,
            type: "claim",
            data: { agent: AGENT, kind: "tests_pass", text: truncate(payload.last_assistant_message) },
          });
        }
      }
      appendEvent(sessionFile(cwd, current), { session: current, type: "task.stop", data });
      clearCurrentSession(cwd);
      return { handled: true, recorded: 1, session: current };
    }

    const events = mapHookPayload(payload, session);
    if (events.length === 0) return { handled: true, recorded: 0 };

    // Tool events only belong to an active task in this project.
    if (evName !== "UserPromptSubmit" && !readCurrentSession(cwd)) {
      return { handled: true, recorded: 0 };
    }

    if (evName === "UserPromptSubmit") {
      const meta = readMeta(cwd, session);
      if (typeof meta.model === "string") events[0].data.model = meta.model;
    }

    const file = sessionFile(cwd, session);
    for (const e of events) appendEvent(file, e);
    if (evName === "UserPromptSubmit") writeCurrentSession(cwd, session);

    return { handled: true, recorded: events.length, session };
  } catch (e) {
    logError(cwd, (e as Error).message);
    return { handled: false, recorded: 0, error: (e as Error).message };
  }
}
