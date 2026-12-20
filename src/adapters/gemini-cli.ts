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
import type { HookResult } from "./claude-code.js";

export const AGENT = "gemini-cli";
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

/** AfterTool tool_response is `{llmContent, returnDisplay, error?}`; error may also be a plain string. */
function isErrorResponse(resp: unknown): boolean {
  if (resp == null) return false;
  if (typeof resp === "string") {
    return /^\s*(error|failed|enoent|eacces|permission denied)\b/i.test(resp);
  }
  if (typeof resp === "object") {
    const r = resp as Record<string, unknown>;
    if (r.is_error === true || r.isError === true) return true;
    if (typeof r.error === "string" && r.error.length > 0) return true;
    if (r.error && typeof r.error === "object") return true;
  }
  return false;
}

function responseText(resp: unknown): string {
  if (typeof resp === "string") return resp;
  if (resp && typeof resp === "object") {
    const r = resp as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof r.llmContent === "string") parts.push(r.llmContent);
    if (typeof r.returnDisplay === "string") parts.push(r.returnDisplay);
    if (typeof r.output === "string") parts.push(r.output);
    if (typeof r.stdout === "string") parts.push(r.stdout);
    return parts.join("\n");
  }
  return "";
}

/**
 * run_shell_command surfaces its exit code as an "Exit Code: N" field in the
 * response text (sometimes embedded in JSON). Prefer an explicit numeric field.
 */
function exitCodeOf(resp: unknown): number | undefined {
  if (resp && typeof resp === "object") {
    const r = resp as Record<string, unknown>;
    for (const k of ["exitCode", "exit_code", "returnCode", "returncode", "code"]) {
      if (typeof r[k] === "number") return r[k] as number;
    }
  }
  const m = responseText(resp).match(/\bExit\s*Code\b"?\s*[:=]?\s*(\d+)/i);
  if (m) return Number(m[1]);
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
 * Map a Gemini CLI hook payload to RavenDevTrace events.
 * Pure: does not touch disk. `SessionStart`, `AfterAgent`, and `SessionEnd`
 * are handled by the caller (they touch the pointer/meta files, not the chain).
 */
export function mapGeminiHookPayload(payload: Record<string, unknown>, session: string): EventInput[] {
  const ev = typeof payload.hook_event_name === "string" ? payload.hook_event_name : "";
  const base = { agent: AGENT };

  switch (ev) {
    case "BeforeAgent": {
      return [
        {
          session,
          type: "task.start",
          data: {
            ...base,
            prompt: truncate(typeof payload.prompt === "string" ? payload.prompt : ""),
            geminiSessionId: typeof payload.session_id === "string" ? payload.session_id : undefined,
            cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
          },
        },
      ];
    }

    case "BeforeTool": {
      const tool = typeof payload.tool_name === "string" ? payload.tool_name : "unknown";
      const input = (payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {}) as Record<string, unknown>;
      return [{ session, type: "tool.pre", data: { ...base, tool, ...summarizeToolInput(input) } }];
    }

    case "AfterTool": {
      const tool = typeof payload.tool_name === "string" ? payload.tool_name : "unknown";
      const input = (payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {}) as Record<string, unknown>;
      const resp = payload.tool_response;
      const ok = !isErrorResponse(resp);
      const summary = summarizeToolInput(input);
      const durationMs = typeof payload.duration_ms === "number" ? payload.duration_ms : undefined;
      const p = filePathOf(input);

      const events: EventInput[] = [
        { session, type: "tool.post", data: { ...base, tool, ...summary, ok, durationMs } },
      ];
      if (!ok) return events;

      if (tool === "write_file" && p) {
        events.push({
          session,
          type: "file.write",
          data: {
            ...base,
            path: p,
            bytes: typeof input.content === "string" ? Buffer.byteLength(input.content, "utf8") : undefined,
            content: typeof input.content === "string" ? truncate(input.content) : undefined,
          },
        });
      } else if (tool === "replace" && p) {
        events.push({
          session,
          type: "file.write",
          data: {
            ...base,
            path: p,
            edit: true,
            content: typeof input.new_string === "string" ? truncate(input.new_string) : undefined,
          },
        });
      } else if (tool === "read_file" && p) {
        events.push({ session, type: "file.read", data: { ...base, path: p, offset: input.offset, limit: input.limit } });
      } else if (tool === "run_shell_command" && typeof input.command === "string") {
        events.push({
          session,
          type: "command.run",
          data: {
            ...base,
            cmd: truncate(input.command),
            exitCode: exitCodeOf(resp) ?? 0,
          },
        });
      }
      return events;
    }

    default:
      return [];
  }
}

function logError(cwd: string, message: string): void {
  try {
    const dir = ravendevtraceDir(cwd);
    if (fs.existsSync(dir)) {
      fs.appendFileSync(path.join(dir, "error.log"), `${new Date().toISOString()} gemini-cli hook: ${message}\n`, "utf8");
    }
  } catch {
    /* swallow: fail-open */
  }
}

/** Gemini CLI exposes GEMINI_PROJECT_DIR to hooks; payload.cwd may follow the agent. */
function resolveRoot(payload: Record<string, unknown>, defaultCwd: string): string {
  const envDir = process.env.GEMINI_PROJECT_DIR;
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
 * Process one Gemini CLI hook payload from stdin. Never throws: a broken
 * RavenDevTrace must never block the developer's agent.
 */
export function handleGeminiHook(payload: Record<string, unknown>, defaultCwd: string): HookResult {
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

    if (evName === "AfterAgent" || evName === "SessionEnd") {
      // stop_hook_active means another hook forced a retry; the task is not over.
      if (evName === "AfterAgent" && payload.stop_hook_active === true) {
        return { handled: true, recorded: 0 };
      }
      const current = readCurrentSession(cwd);
      if (!current) return { handled: true, recorded: 0 };
      const data: Record<string, unknown> = {
        agent: AGENT,
        reason:
          evName === "SessionEnd" && typeof payload.reason === "string"
            ? payload.reason
            : evName === "AfterAgent"
              ? "after_agent"
              : "session_end",
      };
      let recorded = 0;
      if (evName === "AfterAgent" && typeof payload.prompt_response === "string") {
        data.lastMessage = truncate(payload.prompt_response);
        if (looksLikeTestsPassClaim(payload.prompt_response)) {
          appendEvent(sessionFile(cwd, current), {
            session: current,
            type: "claim",
            data: { agent: AGENT, kind: "tests_pass", text: truncate(payload.prompt_response) },
          });
          recorded++;
        }
      }
      appendEvent(sessionFile(cwd, current), { session: current, type: "task.stop", data });
      recorded++;
      clearCurrentSession(cwd);
      return { handled: true, recorded, session: current };
    }

    const events = mapGeminiHookPayload(payload, session);
    if (events.length === 0) return { handled: true, recorded: 0 };

    // Tool events only belong to an active task in this project.
    if (evName !== "BeforeAgent" && !readCurrentSession(cwd)) {
      return { handled: true, recorded: 0 };
    }

    if (evName === "BeforeAgent") {
      const meta = readMeta(cwd, session);
      if (typeof meta.model === "string") events[0].data.model = meta.model;
    }

    const file = sessionFile(cwd, session);
    for (const e of events) appendEvent(file, e);
    if (evName === "BeforeAgent") writeCurrentSession(cwd, session);

    return { handled: true, recorded: events.length, session };
  } catch (e) {
    logError(cwd, (e as Error).message);
    return { handled: false, recorded: 0, error: (e as Error).message };
  }
}
