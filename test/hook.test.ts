import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { handleClaudeCodeHook, mapHookPayload } from "../src/adapters/claude-code.js";
import { readCurrentSession, isPaused, setPaused } from "../src/store/project.js";
import { readChain, verifyChain } from "../src/store/chain.js";

let dir: string;
let logs: string[];

function exec(args: string[], cwd = dir): { code: number; out: string } {
  logs = [];
  const code = run(args, { cwd, out: (s) => logs.push(s), err: (s) => logs.push(s) });
  return { code, out: logs.join("\n") };
}

function hook(payload: Record<string, unknown>, cwd = dir) {
  return handleClaudeCodeHook(payload, cwd);
}

function sessionEvents(sid: string) {
  return readChain(path.join(dir, ".ravendevtrace", "sessions", `${sid}.jsonl`));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-hook-"));
  exec(["init"]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("mapHookPayload", () => {
  it("maps UserPromptSubmit to task.start with prompt", () => {
    const evs = mapHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "abc", prompt: "add login API", cwd: "/x" },
      "abc"
    );
    expect(evs).toHaveLength(1);
    expect(evs[0].type).toBe("task.start");
    expect(evs[0].data.prompt).toBe("add login API");
    expect(evs[0].data.agent).toBe("claude-code");
  });

  it("maps PreToolUse Edit to tool.pre with path summary", () => {
    const evs = mapHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "abc",
        tool_name: "Edit",
        tool_input: { file_path: "src/auth.ts", old_string: "a", new_string: "bb" },
        tool_use_id: "toolu_1",
      },
      "abc"
    );
    expect(evs).toHaveLength(1);
    expect(evs[0].type).toBe("tool.pre");
    expect(evs[0].data).toMatchObject({ tool: "Edit", path: "src/auth.ts", oldLength: 1, newLength: 2, toolUseId: "toolu_1" });
  });

  it("maps PostToolUse Write to tool.post + file.write", () => {
    const evs = mapHookPayload(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_input: { file_path: "src/new.ts", content: "hello" },
        tool_response: { filePath: "src/new.ts" },
      },
      "abc"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post", "file.write"]);
    expect(evs[1].data).toMatchObject({ path: "src/new.ts", bytes: 5 });
  });

  it("maps PostToolUse Edit to file.write with edit flag", () => {
    const evs = mapHookPayload(
      { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "a.ts" }, tool_response: {} },
      "abc"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post", "file.write"]);
    expect(evs[1].data.edit).toBe(true);
  });

  it("maps PostToolUse Read to file.read", () => {
    const evs = mapHookPayload(
      { hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "README.md", offset: 10, limit: 20 }, tool_response: {} },
      "abc"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post", "file.read"]);
    expect(evs[1].data).toMatchObject({ path: "README.md", offset: 10, limit: 20 });
  });

  it("maps PostToolUse Bash to command.run with exit code", () => {
    const evs = mapHookPayload(
      { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exitCode: 0 } },
      "abc"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post", "command.run"]);
    expect(evs[1].data).toMatchObject({ cmd: "npm test", exitCode: 0 });
  });

  it("does not emit file/command events when the tool response is an error", () => {
    const evs = mapHookPayload(
      { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "false" }, tool_response: { is_error: true } },
      "abc"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post"]);
    expect(evs[0].data.ok).toBe(false);
  });

  it("returns nothing for Stop / SessionEnd (resolved against the pointer by the caller)", () => {
    expect(mapHookPayload({ hook_event_name: "Stop", session_id: "abc" }, "abc")).toEqual([]);
    expect(mapHookPayload({ hook_event_name: "SessionEnd", session_id: "abc" }, "abc")).toEqual([]);
  });

  it("ignores unknown hook events", () => {
    expect(mapHookPayload({ hook_event_name: "Notification" }, "abc")).toEqual([]);
  });

  it("truncates very long prompts", () => {
    const evs = mapHookPayload({ hook_event_name: "UserPromptSubmit", prompt: "x".repeat(50_000) }, "abc");
    const p = evs[0].data.prompt as string;
    expect(p.length).toBeLessThan(21_000);
    expect(p.endsWith("…[truncated]")).toBe(true);
  });
});

describe("handleClaudeCodeHook lifecycle", () => {
  it("full session: prompt → pre → post/write → bash → stop produces a valid chain", () => {
    expect(hook({ hook_event_name: "UserPromptSubmit", session_id: "sess1", prompt: "add login", cwd: dir }).recorded).toBe(1);
    expect(readCurrentSession(dir)).toBe("sess1");

    expect(hook({ hook_event_name: "PreToolUse", session_id: "sess1", tool_name: "Edit", tool_input: { file_path: "src/auth.ts" }, cwd: dir }).recorded).toBe(1);
    expect(hook({ hook_event_name: "PostToolUse", session_id: "sess1", tool_name: "Edit", tool_input: { file_path: "src/auth.ts" }, tool_response: {}, cwd: dir }).recorded).toBe(2);
    expect(hook({ hook_event_name: "PostToolUse", session_id: "sess1", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exitCode: 0 }, cwd: dir }).recorded).toBe(2);
    expect(hook({ hook_event_name: "Stop", session_id: "sess1", cwd: dir }).recorded).toBe(1);
    expect(readCurrentSession(dir)).toBeNull();

    const events = sessionEvents("sess1");
    expect(events.map((e) => e.type)).toEqual([
      "task.start",
      "tool.pre",
      "tool.post",
      "file.write",
      "tool.post",
      "command.run",
      "task.stop",
    ]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(verifyChain(path.join(dir, ".ravendevtrace", "sessions", "sess1.jsonl"))).toEqual({ ok: true, count: 7 });
  });

  it("ignores tool events when no task is active (no pointer)", () => {
    const r = hook({ hook_event_name: "PostToolUse", session_id: "orphan", tool_name: "Bash", tool_input: { command: "echo hi" }, tool_response: {}, cwd: dir });
    expect(r.recorded).toBe(0);
    expect(fs.existsSync(path.join(dir, ".ravendevtrace", "sessions", "orphan.jsonl"))).toBe(false);
  });

  it("records nothing while paused", () => {
    setPaused(dir, true);
    expect(isPaused(dir)).toBe(true);
    const r = hook({ hook_event_name: "UserPromptSubmit", session_id: "p1", prompt: "hi", cwd: dir });
    expect(r.recorded).toBe(0);
    expect(fs.existsSync(path.join(dir, ".ravendevtrace", "sessions", "p1.jsonl"))).toBe(false);
    setPaused(dir, false);
    expect(hook({ hook_event_name: "UserPromptSubmit", session_id: "p1", prompt: "hi", cwd: dir }).recorded).toBe(1);
  });

  it("records nothing in an uninitialized project", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-noinit-"));
    try {
      const r = handleClaudeCodeHook({ hook_event_name: "UserPromptSubmit", session_id: "x", prompt: "hi", cwd: other }, other);
      expect(r.recorded).toBe(0);
      expect(r.handled).toBe(false);
      expect(fs.existsSync(path.join(other, ".ravendevtrace"))).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("a second prompt starts a new task without a Stop in between", () => {
    hook({ hook_event_name: "UserPromptSubmit", session_id: "s2", prompt: "first", cwd: dir });
    hook({ hook_event_name: "PostToolUse", session_id: "s2", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: {}, cwd: dir });
    hook({ hook_event_name: "UserPromptSubmit", session_id: "s2", prompt: "second", cwd: dir });
    const evs = sessionEvents("s2");
    expect(evs.filter((e) => e.type === "task.start")).toHaveLength(2);
    expect(verifyChain(path.join(dir, ".ravendevtrace", "sessions", "s2.jsonl")).ok).toBe(true);
  });

  it("SessionEnd stops the active task and clears the pointer", () => {
    hook({ hook_event_name: "UserPromptSubmit", session_id: "s3", prompt: "x", cwd: dir });
    const r = hook({ hook_event_name: "SessionEnd", session_id: "s3", cwd: dir });
    expect(r.recorded).toBe(1);
    expect(readCurrentSession(dir)).toBeNull();
    expect(sessionEvents("s3").at(-1)!.type).toBe("task.stop");
  });

  it("redacts secrets in prompts before they hit disk", () => {
    hook({ hook_event_name: "UserPromptSubmit", session_id: "s4", prompt: "use key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz1234567890 please", cwd: dir });
    const raw = fs.readFileSync(path.join(dir, ".ravendevtrace", "sessions", "s4.jsonl"), "utf8");
    expect(raw).not.toContain("sk-ant-api03");
    expect(raw).toContain("REDACTED");
  });

  it("falls back to the default cwd when payload has no cwd", () => {
    const r = handleClaudeCodeHook({ hook_event_name: "UserPromptSubmit", session_id: "s5", prompt: "hi" }, dir);
    expect(r.recorded).toBe(1);
  });

  it("never throws on a malformed payload", () => {
    expect(() => handleClaudeCodeHook({ hook_event_name: "PostToolUse", tool_input: "not-an-object", tool_response: 42, session_id: 7 }, dir)).not.toThrow();
  });
});

describe("CLI: ravendevtrace hook claude-code", () => {
  it("reads a hook payload from provided stdin and exits 0", () => {
    const payload = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "cli1", prompt: "from stdin", cwd: dir });
    logs = [];
    const code = run(["hook", "claude-code"], { cwd: dir, out: (s) => logs.push(s), err: (s) => logs.push(s), stdin: payload });
    expect(code).toBe(0);
    expect(sessionEvents("cli1")).toHaveLength(1);
    expect(sessionEvents("cli1")[0].data.prompt).toBe("from stdin");
  });

  it("exits 0 even on invalid JSON stdin (fail-open)", () => {
    logs = [];
    const code = run(["hook", "claude-code"], { cwd: dir, out: (s) => logs.push(s), err: (s) => logs.push(s), stdin: "{not json" });
    expect(code).toBe(0);
  });

  it("exits 0 on empty stdin", () => {
    logs = [];
    const code = run(["hook", "claude-code"], { cwd: dir, out: (s) => logs.push(s), err: (s) => logs.push(s), stdin: "" });
    expect(code).toBe(0);
  });

  it("rejects unknown agent adapters with exit 2", () => {
    logs = [];
    const code = run(["hook", "gemini"], { cwd: dir, out: (s) => logs.push(s), err: (s) => logs.push(s), stdin: "{}" });
    expect(code).toBe(2);
  });
});
