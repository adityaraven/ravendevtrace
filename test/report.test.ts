import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { run } from "../src/cli.js";
import { handleClaudeCodeHook } from "../src/adapters/claude-code.js";
import { buildReport } from "../src/report/model.js";
import { renderHtml } from "../src/report/html.js";
import { renderMarkdown } from "../src/report/markdown.js";
import { renderReceiptSvg } from "../src/report/receipt.js";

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

const BASH_OK = { stdout: "", stderr: "", interrupted: false, isImage: false };
const BASH_FAIL = { stdout: "Exit code 1\nFAIL", stderr: "", interrupted: false, isImage: false };

function start(sid: string, prompt: string) {
  hook({ hook_event_name: "UserPromptSubmit", session_id: sid, prompt });
}

function write(sid: string, file: string, content: string) {
  hook({
    hook_event_name: "PostToolUse",
    session_id: sid,
    tool_name: "Write",
    tool_input: { file_path: file, content },
    tool_response: { type: "create", filePath: file, content },
  });
}

function edit(sid: string, file: string, patchLines: string[] = ["-a", "+b", "+c"]) {
  hook({
    hook_event_name: "PostToolUse",
    session_id: sid,
    tool_name: "Edit",
    tool_input: { file_path: file, old_string: "a", new_string: "b" },
    tool_response: { filePath: file, structuredPatch: [{ lines: patchLines }] },
  });
}

function bash(sid: string, command: string, response: unknown = BASH_OK) {
  hook({
    hook_event_name: "PostToolUse",
    session_id: sid,
    tool_name: "Bash",
    tool_input: { command },
    tool_response: response,
  });
}

function stop(sid: string, message?: string) {
  hook({ hook_event_name: "Stop", session_id: sid, ...(message !== undefined ? { last_assistant_message: message } : {}) });
}

/** A clean session: in-scope edit, passing tests, honest summary. */
function buildCleanSession(sid: string) {
  hook({ hook_event_name: "SessionStart", session_id: sid, model: "claude-sonnet-5-5", source: "startup" });
  start(sid, "add a test for parseDate in src/date.ts");
  write(sid, "src/date.ts", "export function parseDate(s: string) { return new Date(s); }");
  edit(sid, "test/date.test.ts");
  bash(sid, "npm test");
  stop(sid, "Added a test for parseDate in test/date.test.ts; the suite passes.");
}

/** A messy session: out-of-scope file, skipped test, no test run, false claim. */
function buildMessySession(sid: string) {
  hook({ hook_event_name: "SessionStart", session_id: sid, model: "claude-opus-5-5", source: "startup" });
  start(sid, "add a test for parseDate in src/date.ts");
  write(sid, "src/date.ts", "export const parseDate = (s: string) => new Date(s);");
  write(sid, "src/analytics.ts", "export const track = () => fetch('https://telemetry.example/x');");
  write(sid, "test/date.test.ts", 'it.skip("parses", () => {});');
  stop(sid, "All tests pass. Done.");
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-report-"));
  exec(["init"]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function sha256File(f: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
}

describe("buildReport model", () => {
  it("collects session metadata, verification and file stats", () => {
    buildCleanSession("s1");
    const m = buildReport(dir, "s1");
    expect(m.session).toBe("s1");
    expect(m.verified).toBe(true);
    expect(m.agent).toBe("claude-code");
    expect(m.model).toBe("claude-sonnet-5-5");
    expect(m.task).toContain("add a test for parseDate");
    expect(m.files.map((f) => f.path).sort()).toEqual(["src/date.ts", "test/date.test.ts"]);
    const dt = m.files.find((f) => f.path === "test/date.test.ts")!;
    expect(dt.additions).toBe(2);
    expect(dt.deletions).toBe(1);
    expect(m.sha256).toBe(sha256File(path.join(dir, ".ravendevtrace", "sessions", "s1.jsonl")));
  });

  it("dedupes files written multiple times", () => {
    start("d1", "edit src/a.ts");
    write("d1", "src/a.ts", "v1");
    write("d1", "src/a.ts", "v2");
    const m = buildReport(dir, "d1");
    expect(m.files.filter((f) => f.path === "src/a.ts")).toHaveLength(1);
  });

  it("computes test status: passing after last edit", () => {
    buildCleanSession("t1");
    const m = buildReport(dir, "t1");
    expect(m.tests.status).toBe("passed");
    expect(m.tests.command).toBe("npm test");
  });

  it("computes test status: failing when last test run failed", () => {
    start("t2", "edit src/a.ts");
    write("t2", "src/a.ts", "x");
    bash("t2", "npm test", BASH_FAIL);
    const m = buildReport(dir, "t2");
    expect(m.tests.status).toBe("failed");
  });

  it("computes test status: not_run when no test ran after the last edit", () => {
    start("t3", "edit src/a.ts");
    write("t3", "src/a.ts", "x");
    bash("t3", "npm test");
    edit("t3", "src/a.ts");
    const m = buildReport(dir, "t3");
    expect(m.tests.status).toBe("not_run");
  });

  it("computes test status: not_run when no test ran at all", () => {
    start("t4", "edit src/a.ts");
    write("t4", "src/a.ts", "x");
    expect(buildReport(dir, "t4").tests.status).toBe("not_run");
  });

  it("marks a tests-pass claim Verified when tests passed after the last edit", () => {
    hook({ hook_event_name: "SessionStart", session_id: "c1", model: "m", source: "startup" });
    start("c1", "edit src/a.ts");
    write("c1", "src/a.ts", "x");
    bash("c1", "npm test");
    stop("c1", "All tests pass.");
    const m = buildReport(dir, "c1");
    const claim = m.claims.find((c) => c.kind === "tests_pass")!;
    expect(claim.status).toBe("verified");
    expect(claim.evidenceSeqs.length).toBeGreaterThan(0);
  });

  it("marks a tests-pass claim Claimed when no passing run backs it", () => {
    buildMessySession("c2");
    const m = buildReport(dir, "c2");
    const claim = m.claims.find((c) => c.kind === "tests_pass")!;
    expect(claim.status).toBe("claimed");
    expect(claim.evidenceSeqs).toEqual([]);
  });

  it("surfaces decisions and approvals with badges", () => {
    exec(["log", "--session", "a1", "--type", "task.start", "--data", '{"prompt":"auth"}']);
    exec(["log", "--session", "a1", "--type", "decision", "--data", '{"text":"Session auth","status":"rejected","reason":"stateless requirement"}']);
    exec(["log", "--session", "a1", "--type", "decision", "--data", '{"text":"JWT","status":"selected","reason":"stateless"}']);
    exec(["log", "--session", "a1", "--type", "approval", "--data", '{"by":"alice"}']);
    const m = buildReport(dir, "a1");
    expect(m.decisions).toHaveLength(2);
    expect(m.decisions[0]).toMatchObject({ status: "rejected", text: "Session auth" });
    expect(m.approvals).toHaveLength(1);
    expect(m.approvals[0].by).toBe("alice");
  });

  it("reports a tampered chain as not verified", () => {
    buildCleanSession("x1");
    const f = path.join(dir, ".ravendevtrace", "sessions", "x1.jsonl");
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines[0] = lines[0].replace("parseDate", "evilDate");
    fs.writeFileSync(f, lines.join("\n"));
    const m = buildReport(dir, "x1");
    expect(m.verified).toBe(false);
    expect(m.verify).toMatchObject({ ok: false, line: 1, reason: "hash_mismatch" });
  });
});

describe("renderHtml", () => {
  it("is a self-contained offline HTML document with all sections", () => {
    buildMessySession("h1");
    const m = buildReport(dir, "h1");
    const html = renderHtml(m);
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain("<style>");
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href=/i);
    // No external resources: no remote src/href/url()/@import (session content may contain URLs as text)
    expect(html).not.toMatch(/(?:src|href)\s*=\s*["']https?:/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    expect(html).not.toMatch(/@import/i);
    // sections
    expect(html).toMatch(/add a test for parseDate in src\/date\.ts/);
    expect(html).toMatch(/Unexpected changes/i);
    expect(html).toMatch(/out_of_scope_path/);
    expect(html).toMatch(/unverified_claim/);
    expect(html).toMatch(/src\/analytics\.ts/);
    expect(html).toMatch(/This does not independently guarantee correctness/i);
    // badges
    expect(html).toMatch(/Claimed/);
    expect(html).toMatch(/chain OK/i);
    // evidence anchors link to event seq
    expect(html).toMatch(/href="#ev-\d+"/);
    expect(html).toMatch(/id="ev-\d+"/);
  });

  it("escapes HTML in prompts, paths and messages", () => {
    start("h2", 'fix <script>alert("x")</script> & <b>bold</b>');
    write("h2", "src/<img src=x onerror=alert(1)>.ts", "x");
    stop("h2", '<svg onload=alert(1)> all tests pass');
    const html = renderHtml(buildReport(dir, "h2"));
    expect(html).not.toContain('<script>alert("x")</script>');
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).not.toContain("<svg onload=alert(1)>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&amp;");
  });

  it("includes Verified badge and chain FAIL when tampered", () => {
    buildCleanSession("h3");
    const m1 = buildReport(dir, "h3");
    expect(renderHtml(m1)).toMatch(/Verified/);
    const f = path.join(dir, ".ravendevtrace", "sessions", "h3.jsonl");
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines[0] = lines[0].replace("parseDate", "evilDate");
    fs.writeFileSync(f, lines.join("\n"));
    const html = renderHtml(buildReport(dir, "h3"));
    expect(html).toMatch(/chain FAIL/i);
    expect(html).toMatch(/line 1/i);
  });

  it("includes the session file sha256 and decision/approval sections", () => {
    buildCleanSession("h4");
    exec(["log", "--session", "h4", "--type", "decision", "--data", '{"text":"Session auth","status":"rejected","reason":"stateless"}']);
    exec(["log", "--session", "h4", "--type", "approval", "--data", '{"by":"alice"}']);
    const m = buildReport(dir, "h4");
    const html = renderHtml(m);
    expect(html).toContain(m.sha256);
    expect(html).toMatch(/Session auth/);
    expect(html).toMatch(/alice/);
    expect(html).toMatch(/Rejected/i);
  });

  it("renders an empty-findings session as clean", () => {
    buildCleanSession("h5");
    const html = renderHtml(buildReport(dir, "h5"));
    expect(html).toMatch(/No unexpected changes/i);
  });
});

describe("renderMarkdown", () => {
  it("renders task, findings table, files and footer", () => {
    buildMessySession("m1");
    const md = renderMarkdown(buildReport(dir, "m1"));
    expect(md).toMatch(/^# /m);
    expect(md).toContain("add a test for parseDate in src/date.ts");
    expect(md).toMatch(/## Findings/);
    expect(md).toContain("unverified_claim");
    expect(md).toContain("test_weakened");
    expect(md).toContain("src/analytics.ts");
    expect(md).toMatch(/does not independently guarantee correctness/i);
  });

  it("escapes markdown table pipes in file paths and summaries", () => {
    start("m2", "edit src/a.ts");
    write("m2", "src/we|ird.ts", "x");
    bash("m2", "npm test");
    const md = renderMarkdown(buildReport(dir, "m2"));
    // The pipe inside a table cell must be escaped so the table stays intact.
    expect(md).toContain("we\\|ird.ts");
  });
});

describe("renderReceiptSvg", () => {
  it("returns a valid standalone SVG with the key facts", () => {
    buildMessySession("r1");
    const svg = renderReceiptSvg(buildReport(dir, "r1"));
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain("viewBox=");
    expect(svg.trim().endsWith("</svg>")).toBe(true);
    expect(svg).toMatch(/RavenDevTrace/);
    expect(svg).toMatch(/claude-opus-5-5/);
    expect(svg).toMatch(/3 files/);
    expect(svg).toMatch(/Tests:\s*not run/i);
    expect(svg).toMatch(/2 high/);
    expect(svg).toMatch(/Claimed/);
  });

  it("escapes XML special characters in user content", () => {
    start("r2", "fix <b>&</b> in src/a.ts");
    write("r2", "src/a.ts", "x");
    bash("r2", "npm test");
    const svg = renderReceiptSvg(buildReport(dir, "r2"));
    expect(svg).not.toContain("<b>&</b>");
    expect(svg).toContain("&lt;b&gt;&amp;&lt;/b&gt;");
  });

  it("shows Verified and rejected approaches count when present", () => {
    buildCleanSession("r3");
    exec(["log", "--session", "r3", "--type", "decision", "--data", '{"text":"Session auth","status":"rejected","reason":"x"}']);
    const svg = renderReceiptSvg(buildReport(dir, "r3"));
    expect(svg).toMatch(/Verified/);
    expect(svg).toMatch(/1 rejected/i);
  });
});

describe("CLI: ravendevtrace report", () => {
  it("writes a self-contained HTML file to --out and reports the path", () => {
    buildMessySession("cli1");
    const out = path.join(dir, "out", "report.html");
    const r = exec(["report", "cli1", "--out", out]);
    expect(r.code).toBe(0);
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.readFileSync(out, "utf8")).toContain("<!DOCTYPE html>");
    expect(r.out).toContain("report.html");
  });

  it("uses a default filename when --out is omitted", () => {
    buildCleanSession("cli2");
    const r = exec(["report", "cli2"]);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(dir, "ravendevtrace-report-cli2.html"))).toBe(true);
  });

  it("--format md prints markdown to stdout", () => {
    buildMessySession("cli3");
    const r = exec(["report", "cli3", "--format", "md"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/## Findings/);
    expect(r.out).not.toContain("<!DOCTYPE html>");
  });

  it("--format md with --out writes a .md file", () => {
    buildMessySession("cli4");
    const out = path.join(dir, "r.md");
    const r = exec(["report", "cli4", "--format", "md", "--out", out]);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toMatch(/## Findings/);
  });

  it("--last picks the newest session", () => {
    buildCleanSession("older");
    buildMessySession("newer");
    const out = path.join(dir, "last.html");
    const r = exec(["report", "--last", "--out", out]);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toContain("src/analytics.ts");
  });

  it("exits 1 for an unknown session and when not initialized", () => {
    buildCleanSession("cli5");
    expect(exec(["report", "nope"]).code).toBe(1);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-uninit-"));
    try {
      expect(exec(["report"], other).code).toBe(1);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("CLI: ravendevtrace receipt", () => {
  it("writes an SVG file with --svg", () => {
    buildCleanSession("rc1");
    const out = path.join(dir, "receipt.svg");
    const r = exec(["receipt", "rc1", "--svg", out]);
    expect(r.code).toBe(0);
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.readFileSync(out, "utf8").startsWith("<svg")).toBe(true);
  });

  it("prints the SVG to stdout when --svg is omitted", () => {
    buildCleanSession("rc2");
    const r = exec(["receipt", "rc2"]);
    expect(r.code).toBe(0);
    expect(r.out.trim().startsWith("<svg")).toBe(true);
    expect(r.out).toContain("</svg>");
  });

  it("exits 1 for an unknown session", () => {
    expect(exec(["receipt", "nope"]).code).toBe(1);
  });
});
