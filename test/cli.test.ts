import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";

let dir: string;
let logs: string[];

function exec(args: string[]): { code: number; out: string } {
  logs = [];
  const code = run(args, { cwd: dir, out: (s) => logs.push(s), err: (s) => logs.push(s) });
  return { code, out: logs.join("\n") };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-cli-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("ravendevtrace init", () => {
  it("creates .ravendevtrace structure and config", () => {
    const { code } = exec(["init"]);
    expect(code).toBe(0);
    expect(fs.existsSync(path.join(dir, ".ravendevtrace", "sessions"))).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, ".ravendevtrace", "config.json"), "utf8"));
    expect(cfg.version).toBe(1);
    expect(typeof cfg.createdAt).toBe("string");
  });

  it("adds .ravendevtrace/ to .gitignore without clobbering existing lines", () => {
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
    exec(["init"]);
    const gi = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(gi).toContain("node_modules/");
    expect(gi).toContain(".ravendevtrace/");
  });

  it("is idempotent", () => {
    expect(exec(["init"]).code).toBe(0);
    expect(exec(["init"]).code).toBe(0);
    const gi = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(gi.split(".ravendevtrace/").length - 1).toBe(1);
  });

  it("does not add to .gitignore when --track is passed", () => {
    exec(["init", "--track"]);
    expect(fs.existsSync(path.join(dir, ".gitignore"))).toBe(false);
  });
});

describe("ravendevtrace log + verify", () => {
  it("logs events to a named session and verifies", () => {
    exec(["init"]);
    const r1 = exec(["log", "--session", "s1", "--type", "task.start", "--data", '{"prompt":"add auth"}']);
    expect(r1.code).toBe(0);
    expect(r1.out).toMatch(/seq=1/);
    const r2 = exec(["log", "--session", "s1", "--type", "tool.post", "--data", '{"tool":"Edit","path":"src/a.ts","ok":true}']);
    expect(r2.code).toBe(0);
    expect(r2.out).toMatch(/seq=2/);

    const v = exec(["verify"]);
    expect(v.code).toBe(0);
    expect(v.out).toMatch(/ok/i);
  });

  it("fails with a helpful error when no project or session exists", () => {
    const r = exec(["log", "--type", "task.start", "--data", "{}"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/ravendevtrace init/i);
  });

  it("rejects invalid JSON in --data with exit code 2", () => {
    exec(["init"]);
    const r = exec(["log", "--session", "s1", "--type", "task.start", "--data", "{oops"]);
    expect(r.code).toBe(2);
  });

  it("rejects unknown event types with exit code 2", () => {
    exec(["init"]);
    const r = exec(["log", "--session", "s1", "--type", "nope", "--data", "{}"]);
    expect(r.code).toBe(2);
  });

  it("verify exits 1 and reports the line on tampering", () => {
    exec(["init"]);
    exec(["log", "--session", "s1", "--type", "task.start", "--data", '{"prompt":"a"}']);
    exec(["log", "--session", "s1", "--type", "task.stop", "--data", '{"reason":"b"}']);
    const f = path.join(dir, ".ravendevtrace", "sessions", "s1.jsonl");
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines[0] = lines[0].replace('"a"', '"x"');
    fs.writeFileSync(f, lines.join("\n"));

    const v = exec(["verify"]);
    expect(v.code).toBe(1);
    expect(v.out).toMatch(/line 1/i);
  });

  it("verify on a specific file works outside a project", () => {
    exec(["init"]);
    exec(["log", "--session", "s1", "--type", "task.start", "--data", "{}"]);
    const f = path.join(dir, ".ravendevtrace", "sessions", "s1.jsonl");
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-other-"));
    try {
      const v = run(["verify", f], { cwd: other, out: (s) => logs.push(s), err: (s) => logs.push(s) });
      expect(v).toBe(0);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("redacts secrets from --data before they hit disk", () => {
    exec(["init"]);
    exec(["log", "--session", "s1", "--type", "command.run", "--data", '{"cmd":"export API_KEY=sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz1234567890"}']);
    const raw = fs.readFileSync(path.join(dir, ".ravendevtrace", "sessions", "s1.jsonl"), "utf8");
    expect(raw).not.toContain("sk-ant-api03");
    expect(raw).toContain("REDACTED");
    expect(exec(["verify"]).code).toBe(0);
  });
});
