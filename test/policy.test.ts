import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { appendEvent } from "../src/store/chain.js";
import { buildReport } from "../src/report/model.js";
import {
  evaluatePolicy,
  validatePolicy,
  loadPolicy,
  globToRegExp,
  pathMatches,
  hasBlockingViolation,
  type Policy,
} from "../src/policy/policy.js";

let dir: string;
let logs: string[];

function exec(args: string[], cwd = dir): { code: number; out: string } {
  logs = [];
  const code = run(args, { cwd, out: (s) => logs.push(s), err: (s) => logs.push(s) });
  return { code, out: logs.join("\n") };
}

function logEvent(session: string, type: string, data: Record<string, unknown>) {
  return appendEvent(path.join(dir, ".ravendevtrace", "sessions", `${session}.jsonl`), {
    session,
    type: type as never,
    data,
  });
}

function writePolicy(name: string, policy: unknown): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof policy === "string" ? policy : JSON.stringify(policy, null, 2), "utf8");
  return file;
}

const AUTH_POLICY: Policy = {
  version: 1,
  rules: [
    {
      id: "auth-needs-human",
      when: { path_matches: ["src/auth/**", "**/auth/**"] },
      require: { human_approval: true, tests_passed_after_last_edit: true },
      severity: "high",
    },
    { id: "no-new-deps", forbid: { rule: "new_dependency" } },
    { id: "no-weakened-tests", forbid: { rule: "test_weakened" } },
  ],
};

function authSession(session: string, opts: { approval?: boolean; test?: "pass" | "fail" | "none" } = {}) {
  logEvent(session, "task.start", { prompt: "add login in src/auth/login.ts", agent: "claude-code" });
  logEvent(session, "file.write", { path: "src/auth/login.ts", content: "export const login = () => true;" });
  if (opts.test === "pass") logEvent(session, "command.run", { cmd: "npm test", exitCode: 0 });
  if (opts.test === "fail") logEvent(session, "command.run", { cmd: "npm test", exitCode: 1 });
  if (opts.approval) logEvent(session, "approval", { by: "alice", scope: "src/auth/" });
  logEvent(session, "task.stop", { reason: "stop" });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-policy-"));
  exec(["init"]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("globToRegExp / pathMatches", () => {
  it("matches directory globs with **", () => {
    expect(globToRegExp("src/auth/**").test("src/auth/login.ts")).toBe(true);
    expect(globToRegExp("src/auth/**").test("src/auth/a/b.ts")).toBe(true);
    expect(globToRegExp("src/auth/**").test("src/authorize/x.ts")).toBe(false);
    expect(globToRegExp("**/auth/**").test("src/auth/login.ts")).toBe(true);
    expect(globToRegExp("**/auth/**").test("auth/login.ts")).toBe(true);
    expect(globToRegExp("**/auth/**").test("src/user/login.ts")).toBe(false);
  });

  it("handles single * and ? without crossing directories", () => {
    expect(globToRegExp("*.md").test("README.md")).toBe(true);
    expect(globToRegExp("*.md").test("docs/README.md")).toBe(false);
    expect(globToRegExp("src/*.ts").test("src/a.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
    expect(globToRegExp("src/?.ts").test("src/a.ts")).toBe(true);
    expect(globToRegExp("src/?.ts").test("src/ab.ts")).toBe(false);
    expect(globToRegExp("src/**/test/*.ts").test("src/test/x.ts")).toBe(true);
    expect(globToRegExp("src/**/test/*.ts").test("src/a/b/test/x.ts")).toBe(true);
  });

  it("normalizes Windows separators", () => {
    expect(pathMatches("src\\auth\\login.ts", ["src/auth/**"])).toBe(true);
    expect(pathMatches("./src/auth/login.ts", ["src/auth/**"])).toBe(true);
    expect(pathMatches("src/date.ts", ["src/auth/**"])).toBe(false);
  });
});

describe("validatePolicy", () => {
  it("accepts a valid policy", () => {
    const r = validatePolicy(AUTH_POLICY);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.policy.rules).toHaveLength(3);
  });

  it("rejects non-objects and wrong versions", () => {
    expect(validatePolicy(null).ok).toBe(false);
    expect(validatePolicy([]).ok).toBe(false);
    expect(validatePolicy({ version: 2, rules: [] }).ok).toBe(false);
    expect(validatePolicy({ version: 1 }).ok).toBe(false);
  });

  it("rejects malformed rules", () => {
    const bad = (rules: unknown[]) => validatePolicy({ version: 1, rules }).ok;
    expect(bad([{ forbid: { rule: "x" } }])).toBe(false); // missing id
    expect(bad([{ id: "", forbid: { rule: "x" } }])).toBe(false);
    expect(bad([{ id: "a", forbid: { rule: "x" } }, { id: "a", forbid: { rule: "y" } }])).toBe(false); // duplicate
    expect(bad([{ id: "a" }])).toBe(false); // neither forbid nor require
    expect(bad([{ id: "a", forbid: {} }])).toBe(false);
    expect(bad([{ id: "a", forbid: { rule: "x" }, severity: "critical" }])).toBe(false);
    expect(bad([{ id: "a", forbid: { rule: "x" }, when: { path_matches: "src/**" } }])).toBe(false);
    expect(bad([{ id: "a", require: { human_approval: "yes" } }])).toBe(false);
    expect(bad([{ id: "a", require: { unknown_requirement: true } }])).toBe(false);
  });

  it("accepts a policy with only require rules", () => {
    const r = validatePolicy({ version: 1, rules: [{ id: "tests", require: { tests_passed_after_last_edit: true } }] });
    expect(r.ok).toBe(true);
  });
});

describe("loadPolicy", () => {
  it("loads a valid JSON policy file", () => {
    const file = writePolicy("ai-policy.json", AUTH_POLICY);
    const r = loadPolicy(file);
    expect(r.ok).toBe(true);
  });

  it("reports a missing file", () => {
    const r = loadPolicy(path.join(dir, "nope.json"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not found/i);
  });

  it("reports invalid JSON", () => {
    const file = writePolicy("bad.json", "{ not json");
    const r = loadPolicy(file);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/JSON/i);
  });
});

describe("evaluatePolicy", () => {
  it("requires human approval and passing tests for auth paths", () => {
    authSession("s1");
    const report = buildReport(dir, "s1");
    const violations = evaluatePolicy(report, AUTH_POLICY);
    const ids = violations.map((v) => v.rule);
    expect(ids).toContain("auth-needs-human");
    const auth = violations.filter((v) => v.rule === "auth-needs-human");
    expect(auth).toHaveLength(2);
    expect(auth.every((v) => v.severity === "high")).toBe(true);
    expect(auth.every((v) => v.file === "src/auth/login.ts")).toBe(true);
    expect(auth.every((v) => v.evidence.includes(2))).toBe(true);
    expect(auth.map((v) => v.message).join("\n")).toMatch(/approval/i);
    expect(auth.map((v) => v.message).join("\n")).toMatch(/tests/i);
  });

  it("passes when the auth change has an approval and a passing test run", () => {
    authSession("s1", { approval: true, test: "pass" });
    const report = buildReport(dir, "s1");
    expect(evaluatePolicy(report, AUTH_POLICY)).toHaveLength(0);
  });

  it("still flags a failing test run after the last edit", () => {
    authSession("s1", { approval: true, test: "fail" });
    const report = buildReport(dir, "s1");
    const violations = evaluatePolicy(report, AUTH_POLICY);
    expect(violations).toHaveLength(1);
    expect(violations[0].rule).toBe("auth-needs-human");
    expect(violations[0].message).toMatch(/tests/i);
  });

  it("skips path-scoped rules when no written file matches", () => {
    logEvent("s1", "task.start", { prompt: "edit src/date.ts", agent: "claude-code" });
    logEvent("s1", "file.write", { path: "src/date.ts", content: "export const x = 1;" });
    logEvent("s1", "command.run", { cmd: "npm test", exitCode: 0 });
    const report = buildReport(dir, "s1");
    expect(evaluatePolicy(report, AUTH_POLICY)).toHaveLength(0);
  });

  it("flags forbidden findings such as a weakened test", () => {
    logEvent("s1", "task.start", { prompt: "update tests in test/date.test.ts", agent: "claude-code" });
    logEvent("s1", "file.write", { path: "test/date.test.ts", content: "it.skip('x', () => {})" });
    const report = buildReport(dir, "s1");
    const violations = evaluatePolicy(report, AUTH_POLICY);
    const v = violations.find((x) => x.rule === "no-weakened-tests");
    expect(v).toBeDefined();
    expect(v!.severity).toBe("high"); // default severity for policy rules
    expect(v!.file).toBe("test/date.test.ts");
    expect(v!.evidence).toContain(2);
  });

  it("flags forbidden new dependencies", () => {
    logEvent("s1", "task.start", { prompt: "add logging in src/log.ts", agent: "claude-code" });
    logEvent("s1", "file.write", { path: "package.json", content: JSON.stringify({ dependencies: { lodash: "^4.17.21" } }) });
    logEvent("s1", "file.write", { path: "src/log.ts", content: "export const log = () => {};" });
    const report = buildReport(dir, "s1");
    const violations = evaluatePolicy(report, AUTH_POLICY);
    expect(violations.map((v) => v.rule)).toContain("no-new-deps");
  });

  it("applies when.path_matches to forbidden findings", () => {
    const policy: Policy = {
      version: 1,
      rules: [{ id: "no-deps-in-auth", when: { path_matches: ["src/auth/**"] }, forbid: { rule: "new_dependency" } }],
    };
    logEvent("s1", "task.start", { prompt: "edit package.json", agent: "claude-code" });
    logEvent("s1", "file.write", { path: "package.json", content: JSON.stringify({ dependencies: { lodash: "^4.17.21" } }) });
    expect(evaluatePolicy(buildReport(dir, "s1"), policy)).toHaveLength(0);

    logEvent("s2", "task.start", { prompt: "edit src/auth/package.json", agent: "claude-code" });
    logEvent("s2", "file.write", { path: "src/auth/package.json", content: JSON.stringify({ dependencies: { lodash: "^4.17.21" } }) });
    const v = evaluatePolicy(buildReport(dir, "s2"), policy);
    expect(v).toHaveLength(1);
    expect(v[0].rule).toBe("no-deps-in-auth");
  });

  it("honours an explicit lower severity and hasBlockingViolation", () => {
    const policy: Policy = {
      version: 1,
      rules: [{ id: "no-deps-warn", forbid: { rule: "new_dependency" }, severity: "medium" }],
    };
    logEvent("s1", "task.start", { prompt: "edit package.json", agent: "claude-code" });
    logEvent("s1", "file.write", { path: "package.json", content: JSON.stringify({ dependencies: { lodash: "^4.17.21" } }) });
    const violations = evaluatePolicy(buildReport(dir, "s1"), policy);
    expect(violations).toHaveLength(1);
    expect(violations[0].severity).toBe("medium");
    expect(hasBlockingViolation(violations)).toBe(false);
    expect(hasBlockingViolation([{ ...violations[0], severity: "high" }])).toBe(true);
  });

  it("applies a session-wide require rule without when", () => {
    const policy: Policy = { version: 1, rules: [{ id: "tests-required", require: { tests_passed_after_last_edit: true } }] };
    logEvent("s1", "task.start", { prompt: "edit src/date.ts", agent: "claude-code" });
    logEvent("s1", "file.write", { path: "src/date.ts", content: "export const x = 1;" });
    const v = evaluatePolicy(buildReport(dir, "s1"), policy);
    expect(v).toHaveLength(1);
    expect(v[0].rule).toBe("tests-required");
    expect(v[0].severity).toBe("high");
  });
});

describe("CLI verify --policy", () => {
  it("exits 1 when a session weakens a test", () => {
    logEvent("s1", "task.start", { prompt: "update tests in test/date.test.ts", agent: "claude-code" });
    logEvent("s1", "file.write", { path: "test/date.test.ts", content: "it.skip('x', () => {})" });
    const file = writePolicy("ai-policy.json", AUTH_POLICY);
    const r = exec(["verify", "--policy", file]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL/);
    expect(r.out).toContain("no-weakened-tests");
  });

  it("exits 0 and prints OK for a clean session", () => {
    authSession("s1", { approval: true, test: "pass" });
    const file = writePolicy("ai-policy.json", AUTH_POLICY);
    const r = exec(["verify", "--policy", file]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/OK/);
  });

  it("checks every session unless --session is given", () => {
    authSession("good", { approval: true, test: "pass" });
    authSession("bad");
    const file = writePolicy("ai-policy.json", AUTH_POLICY);

    const all = exec(["verify", "--policy", file]);
    expect(all.code).toBe(1);
    expect(all.out).toContain("bad");

    const onlyGood = exec(["verify", "--policy", file, "--session", "good"]);
    expect(onlyGood.code).toBe(0);

    const onlyBad = exec(["verify", "--policy", file, "--session", "bad"]);
    expect(onlyBad.code).toBe(1);
    expect(onlyBad.out).toContain("auth-needs-human");
  });

  it("exits 0 with WARN for non-blocking (medium) violations", () => {
    logEvent("s1", "task.start", { prompt: "edit package.json", agent: "claude-code" });
    logEvent("s1", "file.write", { path: "package.json", content: JSON.stringify({ dependencies: { lodash: "^4.17.21" } }) });
    const file = writePolicy("ai-policy.json", {
      version: 1,
      rules: [{ id: "no-deps-warn", forbid: { rule: "new_dependency" }, severity: "medium" }],
    });
    const r = exec(["verify", "--policy", file]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/WARN/);
    expect(r.out).toContain("no-deps-warn");
  });

  it("exits 0 when there are no sessions yet", () => {
    const file = writePolicy("ai-policy.json", AUTH_POLICY);
    const r = exec(["verify", "--policy", file]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/OK/);
  });

  it("exits 1 for a missing or invalid policy file", () => {
    const missing = exec(["verify", "--policy", path.join(dir, "missing.json")]);
    expect(missing.code).toBe(1);
    expect(missing.out).toMatch(/not found/i);

    const bad = writePolicy("bad.json", "{ nope");
    const invalid = exec(["verify", "--policy", bad]);
    expect(invalid.code).toBe(1);
  });

  it("exits 1 for an unknown session", () => {
    authSession("s1", { approval: true, test: "pass" });
    const file = writePolicy("ai-policy.json", AUTH_POLICY);
    const r = exec(["verify", "--policy", file, "--session", "nope"]);
    expect(r.code).toBe(1);
  });

  it("fails when the session chain itself is tampered", () => {
    authSession("s1", { approval: true, test: "pass" });
    const file = writePolicy("ai-policy.json", AUTH_POLICY);
    const chainFile = path.join(dir, ".ravendevtrace", "sessions", "s1.jsonl");
    const lines = fs.readFileSync(chainFile, "utf8").split("\n");
    const ev = JSON.parse(lines[0]);
    ev.data.prompt = "tampered";
    lines[0] = JSON.stringify(ev);
    fs.writeFileSync(chainFile, lines.join("\n"), "utf8");

    const r = exec(["verify", "--policy", file]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL/);
  });

  it("prints evidence seq numbers for each violation", () => {
    logEvent("s1", "task.start", { prompt: "update tests in test/date.test.ts", agent: "claude-code" });
    logEvent("s1", "file.write", { path: "test/date.test.ts", content: "it.skip('x', () => {})" });
    const file = writePolicy("ai-policy.json", AUTH_POLICY);
    const r = exec(["verify", "--policy", file]);
    expect(r.out).toMatch(/#2/);
  });
});
