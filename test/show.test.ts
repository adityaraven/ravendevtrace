import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { handleClaudeCodeHook } from "../src/adapters/claude-code.js";

let dir: string;
let logs: string[];

function exec(args: string[], cwd = dir): { code: number; out: string } {
  logs = [];
  const code = run(args, { cwd, out: (s) => logs.push(s), err: (s) => logs.push(s) });
  return { code, out: logs.join("\n") };
}

function hook(payload: Record<string, unknown>) {
  return handleClaudeCodeHook({ ...payload, cwd: dir }, dir);
}

function buildSession(sid: string, prompt = "add login API") {
  hook({ hook_event_name: "UserPromptSubmit", session_id: sid, prompt });
  hook({ hook_event_name: "PreToolUse", session_id: sid, tool_name: "Edit", tool_input: { file_path: "src/auth.ts" } });
  hook({
    hook_event_name: "PostToolUse",
    session_id: sid,
    tool_name: "Edit",
    tool_input: { file_path: "src/auth.ts" },
    tool_response: { filePath: "src/auth.ts", structuredPatch: [{ lines: ["-const a = 1;", "+const a = 2;", "+const b = 3;"] }] },
  });
  hook({
    hook_event_name: "PostToolUse",
    session_id: sid,
    tool_name: "Bash",
    tool_input: { command: "npm test" },
    tool_response: { stdout: "", stderr: "", interrupted: false, isImage: false },
  });
  hook({ hook_event_name: "Stop", session_id: sid, last_assistant_message: "Implemented the login endpoint." });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-show-"));
  exec(["init"]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("ravendevtrace show", () => {
  it("shows the most recent session when no argument is given", () => {
    buildSession("older");
    buildSession("newer", "add signup API");
    const r = exec(["show"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Session: newer/);
    expect(r.out).toMatch(/chain OK/i);
    expect(r.out).toMatch(/add signup API/);
  });

  it("lists events in order with seq, type and a summary", () => {
    buildSession("s1");
    const r = exec(["show", "s1"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/#1\b.*task\.start.*add login API/);
    expect(r.out).toMatch(/#2\b.*tool\.pre.*Edit.*src\/auth\.ts/);
    expect(r.out).toMatch(/#3\b.*tool\.post.*Edit.*src\/auth\.ts/);
    expect(r.out).toMatch(/#4\b.*file\.write.*src\/auth\.ts.*\+2\/-1/);
    expect(r.out).toMatch(/#5\b.*tool\.post.*Bash.*npm test/);
    expect(r.out).toMatch(/#6\b.*command\.run.*npm test.*exit 0/);
    expect(r.out).toMatch(/#7\b.*task\.stop.*stop/);
  });

  it("--last resolves to the newest session", () => {
    buildSession("older");
    buildSession("newer");
    const r = exec(["show", "--last"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Session: newer/);
  });

  it("--json returns session, verified flag and the events", () => {
    buildSession("s1");
    const r = exec(["show", "s1", "--json"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out);
    expect(parsed.session).toBe("s1");
    expect(parsed.verified).toBe(true);
    expect(parsed.events).toHaveLength(7);
    expect(parsed.events[0].type).toBe("task.start");
  });

  it("reports a tampered chain but still renders the events", () => {
    buildSession("s1");
    const f = path.join(dir, ".ravendevtrace", "sessions", "s1.jsonl");
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines[0] = lines[0].replace("add login API", "add evil API");
    fs.writeFileSync(f, lines.join("\n"));

    const r = exec(["show", "s1"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/chain FAIL/i);
    expect(r.out).toMatch(/line 1/i);
    expect(r.out).toMatch(/hash_mismatch/);
  });

  it("fails with exit 1 for an unknown session", () => {
    buildSession("s1");
    const r = exec(["show", "does-not-exist"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/no such session/i);
  });

  it("fails with exit 1 and a hint when there are no sessions", () => {
    const r = exec(["show"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/no sessions/i);
  });

  it("fails with exit 1 when not initialized", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-uninit-"));
    try {
      const r = exec(["show"], other);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/ravendevtrace init/i);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("renders decision, claim and approval events", () => {
    exec(["log", "--session", "d1", "--type", "task.start", "--data", '{"prompt":"auth"}']);
    exec(["log", "--session", "d1", "--type", "decision", "--data", '{"text":"Session-based auth","status":"rejected","reason":"stateless requirement"}']);
    exec(["log", "--session", "d1", "--type", "claim", "--data", '{"text":"All tests pass.","kind":"tests_pass"}']);
    exec(["log", "--session", "d1", "--type", "approval", "--data", '{"by":"alice"}']);
    const r = exec(["show", "d1"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/decision.*rejected.*Session-based auth.*stateless requirement/);
    expect(r.out).toMatch(/claim.*All tests pass\./);
    expect(r.out).toMatch(/approval.*alice/);
  });
});
