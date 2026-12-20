import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { run } from "../src/cli.js";
import { handleMcpMessage, MCP_TOOLS, runMcpStream } from "../src/mcp/server.js";
import { recordDecision, searchDecisions, LEDGER_SESSION } from "../src/store/ledger.js";
import { readChain } from "../src/store/chain.js";

let dir: string;
let logs: string[];

function exec(args: string[], cwd = dir): { code: number; out: string } {
  logs = [];
  const code = run(args, { cwd, out: (s) => logs.push(s), err: (s) => logs.push(s) });
  return { code, out: logs.join("\n") };
}

/** Send one JSON-RPC message through the handler and return the response (or null for notifications). */
function rpc(msg: Record<string, unknown>): any {
  return handleMcpMessage({ cwd: dir }, msg as any);
}

function toolCall(name: string, args: Record<string, unknown> = {}): any {
  return rpc({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name, arguments: args } });
}

function parseToolResult(resp: any): any {
  expect(resp.error).toBeUndefined();
  expect(resp.result.isError).not.toBe(true);
  return JSON.parse(resp.result.content[0].text);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-mcp-"));
  exec(["init"]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("MCP protocol basics", () => {
  it("initialize returns protocolVersion, serverInfo and capabilities.tools", () => {
    const r = rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } });
    expect(r.jsonrpc).toBe("2.0");
    expect(r.id).toBe(1);
    expect(r.result.protocolVersion).toBe("2025-06-18");
    expect(r.result.serverInfo).toEqual({ name: "ravendevtrace", version: expect.any(String) });
    expect(r.result.capabilities).toEqual({ tools: {} });
  });

  it("initialize echoes a supported protocolVersion and falls back for unknown ones", () => {
    const ok = rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    expect(ok.result.protocolVersion).toBe("2024-11-05");
    const unknown = rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "9999-01-01" } });
    expect(unknown.result.protocolVersion).toBe("2025-06-18");
  });

  it("notifications/initialized produces no response", () => {
    expect(rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
  });

  it("ping returns an empty result", () => {
    const r = rpc({ jsonrpc: "2.0", id: 5, method: "ping" });
    expect(r.result).toEqual({});
  });

  it("returns JSON-RPC error -32601 for an unknown method", () => {
    const r = rpc({ jsonrpc: "2.0", id: 7, method: "does/not/exist" });
    expect(r.error.code).toBe(-32601);
    expect(r.id).toBe(7);
  });

  it("returns JSON-RPC error -32600 for a non-object or missing method", () => {
    expect(rpc({ jsonrpc: "2.0", id: 8 }).error.code).toBe(-32600);
    expect(handleMcpMessage({ cwd: dir }, "not an object" as any).error.code).toBe(-32600);
  });

  it("returns -32602 for malformed params on a known method", () => {
    const r = rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: "nope" });
    expect(r.error.code).toBe(-32602);
  });
});

describe("tools/list", () => {
  it("exposes the four ledger tools with JSON schemas", () => {
    const r = rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = r.result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual(["get_constraints", "list_recent_findings", "record_decision", "search_decisions"]);
    for (const t of r.result.tools) {
      expect(typeof t.description).toBe("string");
      expect(t.description.length).toBeGreaterThan(10);
      expect(t.inputSchema).toMatchObject({ type: "object" });
    }
    expect(MCP_TOOLS).toHaveLength(4);
  });
});

describe("tools/call: search_decisions", () => {
  it("finds recorded rejections by query", () => {
    recordDecision(dir, { text: "Session-based auth", status: "rejected", reason: "Stateless requirement / mobile clients", path: "src/auth/" });
    recordDecision(dir, { text: "JWT auth", status: "selected", reason: "stateless", path: "src/auth/" });
    const data = parseToolResult(toolCall("search_decisions", { query: "auth stateless" }));
    expect(Array.isArray(data)).toBe(true);
    expect(data.map((d: any) => d.text).sort()).toEqual(["JWT auth", "Session-based auth"]);
  });

  it("accepts status, path and limit filters and an empty argument object", () => {
    recordDecision(dir, { text: "Session-based auth", status: "rejected", reason: "stateless" });
    recordDecision(dir, { text: "JWT auth", status: "selected", reason: "stateless" });
    expect(parseToolResult(toolCall("search_decisions", {}))).toHaveLength(2);
    expect(parseToolResult(toolCall("search_decisions", { status: "rejected" })).map((d: any) => d.text)).toEqual(["Session-based auth"]);
    expect(parseToolResult(toolCall("search_decisions", { limit: 1 }))).toHaveLength(1);
  });

  it("returns a tool error result (isError) for invalid arguments instead of crashing", () => {
    const r = toolCall("search_decisions", { status: "bogus" });
    expect(r.error).toBeUndefined();
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/status/i);
  });
});

describe("tools/call: get_constraints", () => {
  it("returns path-relevant and global rejections plus approvals", () => {
    recordDecision(dir, { text: "Session-based auth", status: "rejected", reason: "stateless", path: "src/auth/" });
    recordDecision(dir, { text: "JWT auth", status: "selected", reason: "stateless", path: "src/auth/" });
    recordDecision(dir, { text: "No new ORM", status: "rejected", reason: "raw SQL only" });
    const data = parseToolResult(toolCall("get_constraints", { path: "src/auth/login.ts" }));
    expect(data.filter((c: any) => c.kind === "rejected").map((c: any) => c.text).sort()).toEqual(["No new ORM", "Session-based auth"]);
  });

  it("works with no arguments", () => {
    const r = toolCall("get_constraints");
    expect(r.error).toBeUndefined();
    expect(r.result.isError).not.toBe(true);
  });
});

describe("tools/call: record_decision", () => {
  it("persists a hashed decision event to the ledger session", () => {
    const resp = toolCall("record_decision", { text: "Session-based auth", status: "rejected", reason: "Stateless requirement", path: "src/auth/" });
    expect(resp.error).toBeUndefined();
    const data = parseToolResult(resp);
    expect(data).toMatchObject({ ok: true, duplicate: false, session: LEDGER_SESSION });
    const events = readChain(path.join(dir, ".ravendevtrace", "sessions", `${LEDGER_SESSION}.jsonl`));
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ text: "Session-based auth", status: "rejected", reason: "Stateless requirement", path: "src/auth/" });
  });

  it("does not duplicate an identical decision", () => {
    toolCall("record_decision", { text: "JWT auth", status: "selected", reason: "stateless" });
    const data = parseToolResult(toolCall("record_decision", { text: "JWT auth", status: "selected", reason: "stateless" }));
    expect(data.duplicate).toBe(true);
    expect(readChain(path.join(dir, ".ravendevtrace", "sessions", `${LEDGER_SESSION}.jsonl`))).toHaveLength(1);
  });

  it("returns isError for missing text or an invalid status", () => {
    const bad = toolCall("record_decision", { text: "", status: "rejected", reason: "x" });
    expect(bad.result.isError).toBe(true);
    const badStatus = toolCall("record_decision", { text: "x", status: "nope", reason: "x" });
    expect(badStatus.result.isError).toBe(true);
  });
});

describe("tools/call: list_recent_findings", () => {
  it("returns scope findings from recorded sessions", () => {
    exec(["log", "--session", "s1", "--type", "task.start", "--data", '{"prompt":"edit src/a.ts"}']);
    exec(["log", "--session", "s1", "--type", "file.write", "--data", '{"path":"src/other.ts","content":"x"}']);
    const data = parseToolResult(toolCall("list_recent_findings", {}));
    expect(data.some((f: any) => f.rule === "out_of_scope_path" && f.session === "s1")).toBe(true);
  });

  it("accepts since and limit", () => {
    exec(["log", "--session", "s1", "--type", "task.start", "--data", '{"prompt":"edit src/a.ts"}']);
    exec(["log", "--session", "s1", "--type", "file.write", "--data", '{"path":"src/other.ts","content":"x"}']);
    const data = parseToolResult(toolCall("list_recent_findings", { since: new Date(Date.now() - 60_000).toISOString(), limit: 1 }));
    expect(data.length).toBeLessThanOrEqual(1);
  });
});

describe("tools/call: unknown tool", () => {
  it("returns isError with a helpful message", () => {
    const r = toolCall("nope", {});
    expect(r.error).toBeUndefined();
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/unknown tool/i);
  });
});

describe("runMcpStream (newline-delimited JSON-RPC over stdio)", () => {
  it("answers requests, skips notifications, ignores blank lines, and survives bad JSON", async () => {
    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      "{ this is not json",
      "",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_decisions", arguments: {} } }),
    ].join("\n") + "\n";

    const stdin = Readable.from([input]);
    const chunks: string[] = [];
    const stdout = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });

    await runMcpStream({ cwd: dir, stdin, stdout });
    const lines = chunks.join("").split("\n").filter((l) => l.trim().length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(4);

    const responses = lines.map((l) => JSON.parse(l));
    // 3 responses to ids 1, 2, 3 + a parse-error response with id null
    const byId = new Map(responses.map((r) => [r.id, r]));
    expect(byId.get(1).result.serverInfo.name).toBe("ravendevtrace");
    expect(byId.get(2).result.tools).toHaveLength(4);
    expect(byId.get(3).result.isError).not.toBe(true);
    expect(responses.some((r) => r.error && r.error.code === -32700)).toBe(true);
  });

  it("handles a response to a request despite the input not ending in a newline", async () => {
    const stdin = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" })]);
    const chunks: string[] = [];
    const stdout = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    await runMcpStream({ cwd: dir, stdin, stdout });
    const out = chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(out[0]).toMatchObject({ id: 11, result: {} });
  });

  it("handles large payloads split across chunks", async () => {
    const msg = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "record_decision", arguments: { text: "x".repeat(500), status: "rejected", reason: "y".repeat(500) } } });
    const parts = [msg.slice(0, 100), msg.slice(100, 555), msg.slice(555) + "\n"];
    const stdin = Readable.from(parts);
    const chunks: string[] = [];
    const stdout = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    await runMcpStream({ cwd: dir, stdin, stdout });
    const out = chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(out[0].id).toBe(1);
    expect(searchDecisions(dir, {})).toHaveLength(1);
  });
});

describe("CLI: ravendevtrace mcp", () => {
  it("rejects unknown adapters? no—runs with injected stdio and answers initialize", () => {
    logs = [];
    const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n";
    const code = run(["mcp"], { cwd: dir, stdin: input, out: (s) => logs.push(s), err: (s) => logs.push(s) });
    expect(code).toBe(0);
    const lines = logs.join("\n").split("\n").filter(Boolean);
    expect(lines.some((l) => l.includes('"id":1') || l.includes('"id": 1'))).toBe(true);
  });

  it("exits 1 when not initialized", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-uninit-"));
    try {
      logs = [];
      const code = run(["mcp"], { cwd: other, stdin: "", out: (s) => logs.push(s), err: (s) => logs.push(s) });
      expect(code).toBe(1);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});
