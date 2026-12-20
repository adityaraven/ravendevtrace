import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import {
  initProject,
  readCurrentSession,
  writeCurrentSession,
  clearCurrentSession,
  isPaused,
  setPaused,
} from "../src/store/project.js";
import { installClaudeCodeHooks, HOOK_COMMAND } from "../src/adapters/install.js";

let dir: string;
let logs: string[];

function exec(args: string[]): { code: number; out: string } {
  logs = [];
  const code = run(args, { cwd: dir, out: (s) => logs.push(s), err: (s) => logs.push(s) });
  return { code, out: logs.join("\n") };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-proj-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("active session pointer", () => {
  it("round-trips a session id", () => {
    initProject(dir);
    expect(readCurrentSession(dir)).toBeNull();
    writeCurrentSession(dir, "sess-123");
    expect(readCurrentSession(dir)).toBe("sess-123");
    clearCurrentSession(dir);
    expect(readCurrentSession(dir)).toBeNull();
  });

  it("clearing a missing pointer is a no-op", () => {
    initProject(dir);
    expect(() => clearCurrentSession(dir)).not.toThrow();
    expect(readCurrentSession(dir)).toBeNull();
  });

  it("ignores a blank pointer file", () => {
    initProject(dir);
    fs.writeFileSync(path.join(dir, ".ravendevtrace", "current"), "   \n");
    expect(readCurrentSession(dir)).toBeNull();
  });
});

describe("pause / resume", () => {
  it("pause creates the marker, resume removes it", () => {
    exec(["init"]);
    expect(isPaused(dir)).toBe(false);
    expect(exec(["pause"]).code).toBe(0);
    expect(isPaused(dir)).toBe(true);
    expect(exec(["resume"]).code).toBe(0);
    expect(isPaused(dir)).toBe(false);
  });

  it("pause is idempotent and resume when not paused succeeds", () => {
    exec(["init"]);
    expect(exec(["pause"]).code).toBe(0);
    expect(exec(["pause"]).code).toBe(0);
    expect(exec(["resume"]).code).toBe(0);
    expect(exec(["resume"]).code).toReturn;
  });

  it("errors cleanly when not initialized", () => {
    const r = exec(["pause"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/ravendevtrace init/i);
    expect(setPaused(dir, true)).toBe(false);
  });
});

describe("installClaudeCodeHooks", () => {
  it("creates .claude/settings.json with all five hook events", () => {
    const res = installClaudeCodeHooks(dir);
    expect(res.ok).toBe(true);
    const f = path.join(dir, ".claude", "settings.json");
    expect(fs.existsSync(f)).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(f, "utf8"));
    for (const ev of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"]) {
      expect(Array.isArray(cfg.hooks[ev])).toBe(true);
      expect(cfg.hooks[ev][0].hooks[0].command).toBe(HOOK_COMMAND);
    }
    // matcher applies only to the tool events
    expect(cfg.hooks.PreToolUse[0].matcher).toBe("*");
    expect(cfg.hooks.PostToolUse[0].matcher).toBe("*");
    expect(cfg.hooks.UserPromptSubmit[0].matcher).toBeUndefined();
  });

  it("preserves existing settings and existing hooks", () => {
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
    const existing = {
      permissions: { allow: ["Bash(npm test)"] },
      hooks: {
        PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo existing" }] }],
        Stop: [{ hooks: [{ type: "command", command: "echo bye" }] }],
      },
    };
    fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify(existing, null, 2));

    const res = installClaudeCodeHooks(dir);
    expect(res.ok).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf8"));
    expect(cfg.permissions.allow).toEqual(["Bash(npm test)"]);
    expect(cfg.hooks.PostToolUse).toHaveLength(2);
    expect(cfg.hooks.PostToolUse[0].hooks[0].command).toBe("echo existing");
    expect(cfg.hooks.Stop[0].hooks[0].command).toBe("echo bye");
    expect(cfg.hooks.Stop[1].hooks[0].command).toBe(HOOK_COMMAND);
    expect(cfg.hooks.UserPromptSubmit).toHaveLength(1);
  });

  it("is idempotent: installing twice does not duplicate entries", () => {
    installClaudeCodeHooks(dir);
    installClaudeCodeHooks(dir);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf8"));
    for (const ev of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"]) {
      expect(cfg.hooks[ev]).toHaveLength(1);
    }
  });

  it("refuses to overwrite a malformed settings.json", () => {
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
    const f = path.join(dir, ".claude", "settings.json");
    fs.writeFileSync(f, "{ not valid json");
    const res = installClaudeCodeHooks(dir);
    expect(res.ok).toBe(false);
    expect(fs.readFileSync(f, "utf8")).toBe("{ not valid json");
  });

  it("init --agent claude-code initializes and installs in one step", () => {
    const r = exec(["init", "--agent", "claude-code"]);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(dir, ".ravendevtrace", "config.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".claude", "settings.json"))).toBe(true);
  });
});
