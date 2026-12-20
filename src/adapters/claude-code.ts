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
} from "../store/project.js";
import { appendEvent } from "../store/chain.js";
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

function isErrorResponse(resp: unknown): boolean {
  if (resp == null) return false;
  if (typeof resp === "string") return /^error\b/i.test(resp.trim());
  if (typeof resp === "object") {
    const r = resp as Record<string, unknown>;
    if (r.is_error === true || r.isError === true) return true;
    if (typeof r.error === "string" && r.error.length > 0) return true;
  }
  return false;
}

function exitCodeOf(resp: unknown): number | undefined {
  if (resp && typeof resp === "object") {
    const r = resp as Record<string, unknown>;
    for (const k of ["exitCode", "exit_code", "returnCode", "returncode", "code"]) {
      if (typeof r[k] === "number") return r[k] as number;
    }
  }
  return undefined;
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
 * Pure: does not touch disk. `Stop`/`SessionEnd` are intentionally NOT mapped
 * here—the caller resolves them against the active-session pointer instead.
 */
export function mapHookPayload(payload: Record<string, unknown>, session: string): EventInput[] {
  const ev = typeof payload.hook_event_name === "string" ? payload.hook_event_name : "";
  const base = { agent: AGENT };

  switch (ev) {
    case "UserPromptSubmit": {
      return [
        {
          session,
          type: "task.start",
          data: {
            ...base,
            prompt: truncate(typeof payload.prompt === "string" ? payload.prompt : ""),
            claudeSessionId: typeof payload.session_id === "string" ? payload.session_id : undefined,
          },
        },
      ];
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
      const p = filePathOf(input);

      const events: EventInput[] = [
        { session, type: "tool.post", data: { ...base, tool, ...summary, ok, toolUseId } },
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
          },
        });
      } else if ((tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") && p) {
        events.push({ session, type: "file.write", data: { ...base, path: p, edit: true } });
      } else if (tool === "Read" && p) {
        events.push({ session, type: "file.read", data: { ...base, path: p, offset: input.offset, limit: input.limit } });
      } else if (tool === "Bash" && typeof input.command === "string") {
        events.push({
          session,
          type: "command.run",
          data: { ...base, cmd: truncate(input.command), exitCode: exitCodeOf(resp) },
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
 * Process one Claude Code hook payload from stdin. Never throws: a broken
 * DevTrace must never block the developer's agent.
 */
export function handleClaudeCodeHook(payload: Record<string, unknown>, defaultCwd: string): HookResult {
  const cwd = typeof payload.cwd === "string" && payload.cwd.length ? payload.cwd : defaultCwd;

  try {
    if (!isInitialized(cwd)) return { handled: false, recorded: 0 };
    if (isPaused(cwd)) return { handled: false, recorded: 0 };

    const evName = typeof payload.hook_event_name === "string" ? payload.hook_event_name : "";

    if (evName === "Stop" || evName === "SessionEnd") {
      const current = readCurrentSession(cwd);
      if (!current) return { handled: true, recorded: 0 };
      appendEvent(sessionFile(cwd, current), {
        session: current,
        type: "task.stop",
        data: { agent: AGENT, reason: evName === "Stop" ? "stop" : "session_end" },
      });
      // Stop clears the pointer so the next prompt starts a fresh task; SessionEnd
      // clears it too since the agent process is gone.
      clearCurrentSession(cwd);
      return { handled: true, recorded: 1, session: current };
    }

    const session = safeSessionId(payload.session_id);
    const events = mapHookPayload(payload, session);
    if (events.length === 0) return { handled: true, recorded: 0 };

    // Tool events only belong to an active task in this project.
    if (evName !== "UserPromptSubmit" && !readCurrentSession(cwd)) {
      return { handled: true, recorded: 0 };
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
