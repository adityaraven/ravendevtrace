import type { Readable, Writable } from "node:stream";
import { isInitialized } from "../store/project.js";
import {
  recordDecision,
  searchDecisions,
  getConstraints,
  listRecentFindings,
  DECISION_STATUSES,
  type DecisionStatus,
} from "../store/ledger.js";

export const SERVER_NAME = "ravendevtrace";
export const SERVER_VERSION = "0.1.0";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export interface McpContext {
  cwd: string;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: ToolDef[] = [
  {
    name: "search_decisions",
    description:
      "Search recorded development decisions (approaches selected or rejected, with reasons) across this project's sessions. Check this before proposing an approach that may already have been ruled out.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords matched against decision text and reason" },
        status: { type: "string", enum: ["selected", "rejected"], description: "Only decisions with this status" },
        path: { type: "string", description: "Only decisions relevant to this file or directory" },
        limit: { type: "integer", minimum: 1, description: "Maximum number of results (default 20)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_constraints",
    description:
      "Get constraints that apply to a file or directory: rejected approaches (including project-wide ones) and human approvals. Call this before changing or proposing something for a path.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File or directory path; omit for all constraints in the project" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "record_decision",
    description:
      "Record a development decision (an approach selected or rejected, with the reason and optional path scope) in the project's hash-chained ledger. Recording the same text and status again is a no-op.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The approach or decision" },
        status: { type: "string", enum: ["selected", "rejected"] },
        reason: { type: "string", description: "Why it was selected or rejected" },
        path: { type: "string", description: "Optional file or directory this decision applies to" },
      },
      required: ["text", "status", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "list_recent_findings",
    description:
      "List recent 'Unexpected Changes' findings detected across recorded sessions (out-of-scope files, new dependencies, weakened tests, suppressions, network calls, unverified claims).",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "string", description: "ISO 8601 timestamp; only findings at or after this time" },
        limit: { type: "integer", minimum: 1, description: "Maximum number of findings (default 50)" },
      },
      additionalProperties: false,
    },
  },
];

function textResult(data: unknown): Record<string, unknown> {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function errorResult(message: string): Record<string, unknown> {
  return { content: [{ type: "text", text: message }], isError: true };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function callTool(ctx: McpContext, name: string, args: Record<string, unknown>): Record<string, unknown> {
  switch (name) {
    case "search_decisions": {
      const query = args.query;
      if (query !== undefined && typeof query !== "string") return errorResult("query must be a string");
      const status = args.status;
      if (status !== undefined && status !== "selected" && status !== "rejected") {
        return errorResult(`status must be one of: ${DECISION_STATUSES.join(", ")}`);
      }
      const path = args.path;
      if (path !== undefined && typeof path !== "string") return errorResult("path must be a string");
      const limit = args.limit;
      if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1)) {
        return errorResult("limit must be a positive number");
      }
      return textResult(
        searchDecisions(ctx.cwd, {
          query: query as string | undefined,
          status: status as DecisionStatus | undefined,
          path: path as string | undefined,
          limit: limit as number | undefined,
        })
      );
    }

    case "get_constraints": {
      const path = args.path;
      if (path !== undefined && typeof path !== "string") return errorResult("path must be a string");
      return textResult(getConstraints(ctx.cwd, { path: path as string | undefined }));
    }

    case "record_decision": {
      const text = args.text;
      const status = args.status;
      const reason = args.reason;
      const path = args.path;
      if (typeof text !== "string" || text.trim().length === 0) return errorResult("text is required and must be a non-empty string");
      if (status !== "selected" && status !== "rejected") {
        return errorResult(`status must be one of: ${DECISION_STATUSES.join(", ")}`);
      }
      if (typeof reason !== "string") return errorResult("reason is required and must be a string");
      if (path !== undefined && typeof path !== "string") return errorResult("path must be a string");
      const res = recordDecision(ctx.cwd, { text, status, reason, path: path as string | undefined });
      if (!res.ok) return errorResult(res.error);
      return textResult(res);
    }

    case "list_recent_findings": {
      const since = args.since;
      if (since !== undefined && typeof since !== "string") return errorResult("since must be an ISO 8601 string");
      const limit = args.limit;
      if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1)) {
        return errorResult("limit must be a positive number");
      }
      return textResult(listRecentFindings(ctx.cwd, { since: since as string | undefined, limit: limit as number | undefined }));
    }

    default:
      return errorResult(`Unknown tool: ${name}`);
  }
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/**
 * Handle one JSON-RPC message. Returns the response object, or null for
 * notifications (messages without an `id`), which must not be answered.
 */
export function handleMcpMessage(ctx: McpContext, msg: unknown): JsonRpcResponse | null {
  if (!isPlainObject(msg)) return rpcError(null, -32600, "Invalid Request");
  const req = msg as JsonRpcRequest;
  const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
  const id: string | number | null = hasId ? ((req.id as string | number | null) ?? null) : null;

  if (typeof req.method !== "string" || req.method.length === 0) {
    return hasId ? rpcError(id, -32600, "Invalid Request: missing method") : null;
  }

  // Notifications never get a response.
  if (!hasId) return null;

  switch (req.method) {
    case "initialize": {
      const params = isPlainObject(req.params) ? req.params : {};
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    }

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };

    case "tools/call": {
      if (!isPlainObject(req.params)) return rpcError(id, -32602, "Invalid params: expected an object with `name`");
      const name = req.params.name;
      if (typeof name !== "string" || name.length === 0) return rpcError(id, -32602, "Invalid params: `name` must be a string");
      const rawArgs = req.params.arguments;
      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        return rpcError(id, -32602, "Invalid params: `arguments` must be an object");
      }
      const args = (rawArgs as Record<string, unknown> | undefined) ?? {};
      try {
        return { jsonrpc: "2.0", id, result: callTool(ctx, name, args) };
      } catch (e) {
        return { jsonrpc: "2.0", id, result: errorResult(`Tool failed: ${(e as Error).message}`) };
      }
    }

    default:
      return rpcError(id, -32601, `Method not found: ${req.method}`);
  }
}

/**
 * Serve MCP over newline-delimited JSON-RPC on the given streams. Never
 * throws; a malformed line gets a -32700 parse error and processing continues.
 */
export function runMcpStream(opts: { cwd: string; stdin: Readable; stdout: Writable }): Promise<void> {
  const ctx: McpContext = { cwd: opts.cwd };
  return new Promise((resolve) => {
    let buffer = "";
    const write = (resp: JsonRpcResponse | null) => {
      if (resp) opts.stdout.write(JSON.stringify(resp) + "\n");
    };
    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        write(rpcError(null, -32700, "Parse error"));
        return;
      }
      try {
        write(handleMcpMessage(ctx, parsed));
      } catch (e) {
        write(rpcError(null, -32603, `Internal error: ${(e as Error).message}`));
      }
    };

    opts.stdin.setEncoding("utf8");
    opts.stdin.on("data", (chunk: string | Buffer) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        processLine(line);
      }
    });
    opts.stdin.on("end", () => {
      if (buffer.trim().length > 0) processLine(buffer);
      buffer = "";
      resolve();
    });
    opts.stdin.on("error", () => resolve());
  });
}

/** Synchronous helper for the CLI when stdin is provided as a string (tests). */
export function runMcpSync(ctx: McpContext, input: string): string[] {
  const out: string[] = [];
  for (const line of input.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      out.push(JSON.stringify(rpcError(null, -32700, "Parse error")));
      continue;
    }
    try {
      const resp = handleMcpMessage(ctx, parsed);
      if (resp) out.push(JSON.stringify(resp));
    } catch (e) {
      out.push(JSON.stringify(rpcError(null, -32603, `Internal error: ${(e as Error).message}`)));
    }
  }
  return out;
}

export function isMcpInitialized(cwd: string): boolean {
  return isInitialized(cwd);
}
