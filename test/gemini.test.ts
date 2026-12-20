import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { mapGeminiHookPayload, handleGeminiHook, AGENT } from "../src/adapters/gemini-cli.js";
import { installGeminiHooks, GEMINI_HOOK_COMMAND } from "../src/adapters/install.js";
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
  return handleGeminiHook(payload, cwd);
}

function sessionEvents(sid: string) {
  return readChain(path.join(dir, ".ravendevtrace", "sessions", `${sid}.jsonl`));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-gemini-"));
  exec(["init"]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("mapGeminiHookPayload", () => {
  it("maps BeforeAgent to task.start with the prompt and agent=gemini-cli", () => {
    const evs = mapGeminiHookPayload(
      { hook_event_name: "BeforeAgent", session_id: "g1", prompt: "add login API", cwd: "/x", timestamp: "2026-01-01T00:00:00Z" },
      "g1"
    );
    expect(evs).toHaveLength(1);
    expect(evs[0].type).toBe("task.start");
    expect(evs[0].data.prompt).toBe("add login API");
    expect(evs[0].data.agent).toBe(AGENT);
    expect(evs[0].data.agent).toBe("gemini-cli");
    expect(evs[0].data.geminiSessionId).toBe("g1");
    expect(evs[0].data.cwd).toBe("/x");
  });

  it("maps BeforeTool to tool.pre with a summarized input", () => {
    const evs = mapGeminiHookPayload(
      {
        hook_event_name: "BeforeTool",
        session_id: "g1",
        tool_name: "replace",
        tool_input: { file_path: "src/auth.ts", old_string: "a", new_string: "bb" },
      },
      "g1"
    );
    expect(evs).toHaveLength(1);
    expect(evs[0].type).toBe("tool.pre");
    expect(evs[0].data).toMatchObject({ tool: "replace", path: "src/auth.ts", oldLength: 1, newLength: 2 });
    expect(evs[0].data.agent).toBe("gemini-cli");
  });

  it("maps AfterTool write_file to tool.post + file.write with content and bytes", () => {
    const evs = mapGeminiHookPayload(
      {
        hook_event_name: "AfterTool",
        tool_name: "write_file",
        tool_input: { file_path: "src/new.ts", content: "hello world" },
        tool_response: { llmContent: "Successfully wrote to src/new.ts", returnDisplay: "" },
      },
      "g1"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post", "file.write"]);
    expect(evs[0].data).toMatchObject({ tool: "write_file", ok: true });
    expect(evs[1].data).toMatchObject({ path: "src/new.ts", bytes: 11, content: "hello world" });
  });

  it("maps AfterTool replace to file.write with edit flag and new_string as content", () => {
    const evs = mapGeminiHookPayload(
      {
        hook_event_name: "AfterTool",
        tool_name: "replace",
        tool_input: { file_path: "a.ts", old_string: "old", new_string: "new" },
        tool_response: { llmContent: "OK" },
      },
      "g1"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post", "file.write"]);
    expect(evs[1].data).toMatchObject({ path: "a.ts", edit: true, content: "new" });
  });

  it("maps AfterTool read_file to file.read with offset and limit", () => {
    const evs = mapGeminiHookPayload(
      {
        hook_event_name: "AfterTool",
        tool_name: "read_file",
        tool_input: { file_path: "README.md", offset: 10, limit: 20 },
        tool_response: { llmContent: "# hi" },
      },
      "g1"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post", "file.read"]);
    expect(evs[1].data).toMatchObject({ path: "README.md", offset: 10, limit: 20 });
  });

  it("maps AfterTool run_shell_command to command.run with exit code from tool_response", () => {
    const evs = mapGeminiHookPayload(
      {
        hook_event_name: "AfterTool",
        tool_name: "run_shell_command",
        tool_input: { command: "npm test" },
        tool_response: { llmContent: "Command: npm test\nDirectory: /x\nStdout: ok\nStderr: \nExit Code: 0" },
      },
      "g1"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post", "command.run"]);
    expect(evs[1].data).toMatchObject({ cmd: "npm test", exitCode: 0 });
  });

  it("parses a non-zero exit code from llmContent and from a structured field", () => {
    const fromText = mapGeminiHookPayload(
      {
        hook_event_name: "AfterTool",
        tool_name: "run_shell_command",
        tool_input: { command: "npm test" },
        tool_response: { llmContent: "Exit Code: 2\nFAIL" },
      },
      "g1"
    );
    expect(fromText[1].data.exitCode).toBe(2);

    const structured = mapGeminiHookPayload(
      {
        hook_event_name: "AfterTool",
        tool_name: "run_shell_command",
        tool_input: { command: "npm test" },
        tool_response: { exitCode: 1, llmContent: "failed" },
      },
      "g1"
    );
    expect(structured[1].data.exitCode).toBe(1);

    const camel = mapGeminiHookPayload(
      {
        hook_event_name: "AfterTool",
        tool_name: "run_shell_command",
        tool_input: { command: "npm test" },
        tool_response: { returnDisplay: '{"Exit Code": 3}' },
      },
      "g1"
    );
    expect(camel[1].data.exitCode).toBe(3);
  });

  it("treats tool_response.error as a failed tool and emits no file/command events", () => {
    const evs = mapGeminiHookPayload(
      {
        hook_event_name: "AfterTool",
        tool_name: "write_file",
        tool_input: { file_path: "x.ts", content: "a" },
        tool_response: { error: "Permission denied", llmContent: "denied" },
      },
      "g1"
    );
    expect(evs.map((e) => e.type)).toEqual(["tool.post"]);
    expect(evs[0].data.ok).toBe(false);
  });

  it("handles tool_response as a plain string", () => {
    const evs = mapGeminiHookPayload(
      {
        hook_event_name: "AfterTool",
        tool_name: "run_shell_command",
        tool_input: { command: "echo hi" },
        tool_response: "Exit Code: 0\nhi",
      },
      "g1"
    );
    expect(evs[0].data.ok).toBe(true);
    expect(evs[1].data.exitCode).toBe(0);
  });

  it("returns nothing for lifecycle hooks handled by the caller", () => {
    expect(mapGeminiHookPayload({ hook_event_name: "SessionStart", session_id: "g1" }, "g1")).toEqual([]);
    expect(mapGeminiHookPayload({ hook_event_name: "AfterAgent", session_id: "g1", prompt_response: "done" }, "g1")).toEqual([]);
    expect(mapGeminiHookPayload({ hook_event_name: "SessionEnd", session_id: "g1" }, "g1")).toEqual([]);
  });

  it("ignores unknown events and truncates very long prompts", () => {
    expect(mapGeminiHookPayload({ hook_event_name: "AfterModel" }, "g1")).toEqual([]);
    const long = "x".repeat(25_000);
    const evs = mapGeminiHookPayload({ hook_event_name: "BeforeAgent", prompt: long }, "g1");
    expect(String(evs[0].data.prompt).length).toBeLessThan(long.length);
    expect(String(evs[0].data.prompt)).toContain("[truncated]");
  });
});

describe("handleGeminiHook lifecycle", () => {
  it("full session: prompt → pre → post/write → shell → after-agent produces a valid chain", () => {
    expect(hook({ hook_event_name: "BeforeAgent", session_id: "g1", prompt: "add login in src/auth/", cwd: dir }).recorded).toBe(1);
    expect(readCurrentSession(dir)).toBe("g1");

    expect(hook({ hook_event_name: "BeforeTool", session_id: "g1", tool_name: "write_file", tool_input: { file_path: "src/auth/login.ts", content: "x" }, cwd: dir }).recorded).toBe(1);
    expect(hook({ hook_event_name: "AfterTool", session_id: "g1", tool_name: "write_file", tool_input: { file_path: "src/auth/login.ts", content: "export const login = () => true;" }, tool_response: { llmContent: "ok" }, cwd: dir }).recorded).toBe(2);
    expect(hook({ hook_event_name: "AfterTool", session_id: "g1", tool_name: "run_shell_command", tool_input: { command: "npm test" }, tool_response: { llmContent: "Exit Code: 0\nok" }, cwd: dir }).recorded).toBe(2);
    expect(hook({ hook_event_name: "AfterAgent", session_id: "g1", prompt: "add login in src/auth/", prompt_response: "Done. All tests pass.", cwd: dir }).recorded).toBe(2);
    expect(readCurrentSession(dir)).toBeNull();

    const events = sessionEvents("g1");
    expect(events.map((e) => e.type)).toEqual([
      "task.start",
      "tool.pre",
      "tool.post",
      "file.write",
      "tool.post",
      "command.run",
      "claim",
      "task.stop",
    ]);
    expect(events[0].data.agent).toBe("gemini-cli");
    expect(events.at(-1)!.data.lastMessage).toBe("Done. All tests pass.");
    expect(verifyChain(path.join(dir, ".ravendevtrace", "sessions", "g1.jsonl"))).toEqual({ ok: true, count: 8 });
  });

  it("ignores tool events when no task is active", () => {
    const r = hook({ hook_event_name: "AfterTool", session_id: "orphan", tool_name: "run_shell_command", tool_input: { command: "ls" }, tool_response: {}, cwd: dir });
    expect(r.recorded).toBe(0);
    expect(fs.existsSync(path.join(dir, ".ravendevtrace", "sessions", "orphan.jsonl"))).toBe(false);
  });

  it("records nothing while paused or in an uninitialized project", () => {
    setPaused(dir, true);
    expect(hook({ hook_event_name: "BeforeAgent", session_id: "p1", prompt: "hi", cwd: dir }).recorded).toBe(0);
    setPaused(dir, false);

    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-gemini-noinit-"));
    try {
      const r = handleGeminiHook({ hook_event_name: "BeforeAgent", session_id: "x", prompt: "hi", cwd: other }, other);
      expect(r.handled).toBe(false);
      expect(fs.existsSync(path.join(other, ".ravendevtrace"))).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("redacts secrets in prompts before they hit disk", () => {
    hook({ hook_event_name: "BeforeAgent", session_id: "g2", prompt: "use key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz1234567890 please", cwd: dir });
    const raw = fs.readFileSync(path.join(dir, ".ravendevtrace", "sessions", "g2.jsonl"), "utf8");
    expect(raw).not.toContain("sk-ant-api03");
    expect(raw).toContain("REDACTED");
  });

  it("SessionStart stores the model for the next task.start; AfterAgent with stop_hook_active records nothing", () => {
    const s = hook({ hook_event_name: "SessionStart", session_id: "g3", source: "startup", model: "gemini-2.5-pro", cwd: dir });
    expect(s.handled).toBe(true);
    expect(s.recorded).toBe(0);

    hook({ hook_event_name: "BeforeAgent", session_id: "g3", prompt: "hi", cwd: dir });
    expect(sessionEvents("g3")[0].data.model).toBe("gemini-2.5-pro");

    const retry = hook({ hook_event_name: "AfterAgent", session_id: "g3", prompt_response: "tests pass", stop_hook_active: true, cwd: dir });
    expect(retry.recorded).toBe(0);
    expect(readCurrentSession(dir)).toBe("g3");

    const done = hook({ hook_event_name: "AfterAgent", session_id: "g3", prompt_response: "done", stop_hook_active: false, cwd: dir });
    expect(done.recorded).toBe(1);
    expect(readCurrentSession(dir)).toBeNull();
  });

  it("AfterAgent records a claim event only when the response looks like a tests-pass claim", () => {
    hook({ hook_event_name: "BeforeAgent", session_id: "g4", prompt: "x", cwd: dir });
    hook({ hook_event_name: "AfterAgent", session_id: "g4", prompt_response: "I updated the file.", cwd: dir });
    expect(sessionEvents("g4").map((e) => e.type)).toEqual(["task.start", "task.stop"]);

    hook({ hook_event_name: "BeforeAgent", session_id: "g4", prompt: "y", cwd: dir });
    hook({ hook_event_name: "AfterAgent", session_id: "g4", prompt_response: "All tests pass now.", cwd: dir });
    const claims = sessionEvents("g4").filter((e) => e.type === "claim");
    expect(claims).toHaveLength(1);
    expect(claims[0].data).toMatchObject({ kind: "tests_pass", text: "All tests pass now." });
  });

  it("SessionEnd stops the active task and clears the pointer", () => {
    hook({ hook_event_name: "BeforeAgent", session_id: "g5", prompt: "x", cwd: dir });
    const r = hook({ hook_event_name: "SessionEnd", session_id: "g5", reason: "exit", cwd: dir });
    expect(r.recorded).toBe(1);
    expect(readCurrentSession(dir)).toBeNull();
    expect(sessionEvents("g5").at(-1)!.data).toMatchObject({ reason: "exit", agent: "gemini-cli" });
  });

  it("GEMINI_PROJECT_DIR wins over payload.cwd when it is an initialized project", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-gemini-elsewhere-"));
    const prev = process.env.GEMINI_PROJECT_DIR;
    try {
      process.env.GEMINI_PROJECT_DIR = dir;
      const r = handleGeminiHook({ hook_event_name: "BeforeAgent", session_id: "g6", prompt: "hi", cwd: other }, other);
      expect(r.recorded).toBe(1);
      expect(sessionEvents("g6")).toHaveLength(1);
      expect(fs.existsSync(path.join(other, ".ravendevtrace"))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.GEMINI_PROJECT_DIR;
      else process.env.GEMINI_PROJECT_DIR = prev;
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("never throws on a malformed payload", () => {
    expect(() => handleGeminiHook({ hook_event_name: "AfterTool", tool_input: "nope", tool_response: 42, session_id: 7 }, dir)).not.toThrow();
  });
});

describe("CLI: ravendevtrace hook gemini-cli", () => {
  it("reads a hook payload from stdin and exits 0", () => {
    const payload = JSON.stringify({ hook_event_name: "BeforeAgent", session_id: "cli-g1", prompt: "from stdin", cwd: dir });
    logs = [];
    const code = run(["hook", "gemini-cli"], { cwd: dir, out: (s) => logs.push(s), err: (s) => logs.push(s), stdin: payload });
    expect(code).toBe(0);
    expect(sessionEvents("cli-g1")).toHaveLength(1);
    expect(sessionEvents("cli-g1")[0].data.prompt).toBe("from stdin");
    expect(sessionEvents("cli-g1")[0].data.agent).toBe("gemini-cli");
  });

  it("exits 0 even on invalid JSON stdin (fail-open)", () => {
    logs = [];
    expect(run(["hook", "gemini-cli"], { cwd: dir, out: (s) => logs.push(s), err: (s) => logs.push(s), stdin: "{not json" })).toBe(0);
  });

  it("still rejects unknown agent adapters with exit 2", () => {
    logs = [];
    expect(run(["hook", "codex"], { cwd: dir, out: (s) => logs.push(s), err: (s) => logs.push(s), stdin: "{}" })).toBe(2);
  });
});

describe("installGeminiHooks", () => {
  it("creates .gemini/settings.json with the six hook events", () => {
    const r = installGeminiHooks(dir);
    expect(r.ok).toBe(true);
    const file = path.join(dir, ".gemini", "settings.json");
    expect(r.path).toBe(file);
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(Object.keys(cfg.hooks).sort()).toEqual(["AfterAgent", "AfterTool", "BeforeAgent", "BeforeTool", "SessionEnd", "SessionStart"]);
    expect(cfg.hooks.BeforeTool[0].matcher).toBe("*");
    expect(cfg.hooks.AfterTool[0].matcher).toBe("*");
    expect(cfg.hooks.BeforeTool[0].hooks[0]).toMatchObject({ type: "command", command: GEMINI_HOOK_COMMAND });
    expect(cfg.hooks.BeforeAgent[0].hooks[0].command).toBe("ravendevtrace hook gemini-cli");
  });

  it("is idempotent and preserves existing settings and hooks", () => {
    fs.mkdirSync(path.join(dir, ".gemini"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".gemini", "settings.json"),
      JSON.stringify({
        theme: "dark",
        hooks: {
          BeforeTool: [{ matcher: "run_shell_command", hooks: [{ type: "command", command: "./my-guard.sh" }] }],
          AfterModel: [{ hooks: [{ type: "command", command: "./redact.sh" }] }],
        },
      })
    );
    expect(installGeminiHooks(dir).ok).toBe(true);
    expect(installGeminiHooks(dir).ok).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, ".gemini", "settings.json"), "utf8"));
    expect(cfg.theme).toBe("dark");
    expect(cfg.hooks.AfterModel).toHaveLength(1);
    expect(cfg.hooks.BeforeTool).toHaveLength(2);
    expect(cfg.hooks.BeforeTool[0].hooks[0].command).toBe("./my-guard.sh");
    const ours = cfg.hooks.BeforeTool.filter((e: any) => e.hooks.some((h: any) => h.command === GEMINI_HOOK_COMMAND));
    expect(ours).toHaveLength(1);
  });

  it("refuses to touch malformed or non-object settings.json", () => {
    fs.mkdirSync(path.join(dir, ".gemini"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".gemini", "settings.json"), "{ nope");
    const r = installGeminiHooks(dir);
    expect(r.ok).toBe(false);
    expect(fs.readFileSync(path.join(dir, ".gemini", "settings.json"), "utf8")).toBe("{ nope");

    fs.writeFileSync(path.join(dir, ".gemini", "settings.json"), "[]");
    expect(installGeminiHooks(dir).ok).toBe(false);
  });

  it("CLI init --agent gemini-cli installs the hooks; unknown agents exit 2", () => {
    const r = exec(["init", "--agent", "gemini-cli"]);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(dir, ".gemini", "settings.json"))).toBe(true);
    expect(exec(["init", "--agent", "codex"]).code).toBe(2);
  });
});
