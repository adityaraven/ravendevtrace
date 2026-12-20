import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { handleClaudeCodeHook } from "../src/adapters/claude-code.js";
import { analyzeScope, extractScope, hasHighFinding, type Finding } from "../src/detectors/scope.js";
import { readChain } from "../src/store/chain.js";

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

/** Start a session with the given prompt. */
function start(sid: string, prompt: string) {
  hook({ hook_event_name: "UserPromptSubmit", session_id: sid, prompt });
}

/** Simulate a successful Write of a file with given content. */
function write(sid: string, file: string, content: string) {
  hook({
    hook_event_name: "PostToolUse",
    session_id: sid,
    tool_name: "Write",
    tool_input: { file_path: file, content },
    tool_response: { type: "create", filePath: file, content },
  });
}

/** Simulate a successful Edit of a file. */
function edit(sid: string, file: string, oldStr = "a", newStr = "b") {
  hook({
    hook_event_name: "PostToolUse",
    session_id: sid,
    tool_name: "Edit",
    tool_input: { file_path: file, old_string: oldStr, new_string: newStr },
    tool_response: { filePath: file, structuredPatch: [] },
  });
}

/** Simulate a Bash run. */
function bash(sid: string, command: string, response: unknown = BASH_OK) {
  hook({
    hook_event_name: "PostToolUse",
    session_id: sid,
    tool_name: "Bash",
    tool_input: { command },
    tool_response: response,
  });
}

function eventsOf(sid: string) {
  return readChain(path.join(dir, ".ravendevtrace", "sessions", `${sid}.jsonl`));
}

function findingsOf(sid: string, task?: string): Finding[] {
  return analyzeScope(eventsOf(sid), { cwd: dir, task });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-scope-"));
  exec(["init"]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("extractScope", () => {
  it("extracts file paths and directory tokens from a prompt", () => {
    const s = extractScope("add a test for parseDate in src/date.ts and touch the auth/ module, then update README.md");
    expect(s.paths).toContain("src/date.ts");
    expect(s.paths).toContain("README.md");
    expect(s.dirs).toContain("auth/");
  });

  it("ignores ordinary prose words", () => {
    const s = extractScope("implement a secure login API using JWT");
    expect(s.paths).toEqual([]);
    expect(s.dirs).toEqual([]);
  });

  it("treats bare filenames with extensions as paths", () => {
    const s = extractScope("fix package.json and update tsconfig.json");
    expect(s.paths).toContain("package.json");
    expect(s.paths).toContain("tsconfig.json");
  });
});

describe("scope rule: out_of_scope_path", () => {
  it("flags a written file the task never mentioned", () => {
    start("o1", "add a test for parseDate in src/date.ts");
    write("o1", "src/date.ts", "export const x = 1;");
    write("o1", "src/analytics.ts", "export const track = () => {};");
    const f = findingsOf("o1");
    const oos = f.filter((x) => x.rule === "out_of_scope_path");
    expect(oos).toHaveLength(1);
    expect(oos[0].file).toBe("src/analytics.ts");
    expect(oos[0].evidence.length).toBeGreaterThan(0);
  });

  it("does not flag files named in the task", () => {
    start("o2", "add a test for parseDate in src/date.ts");
    write("o2", "src/date.ts", "x");
    write("o2", "test/date.test.ts", "y"); // test/ is conventional
    expect(findingsOf("o2").filter((x) => x.rule === "out_of_scope_path")).toEqual([]);
  });

  it("does not flag files inside a directory named in the task", () => {
    start("o3", "refactor the auth/ module");
    write("o3", "auth/login.ts", "x");
    write("o3", "auth/session.ts", "y");
    expect(findingsOf("o3").filter((x) => x.rule === "out_of_scope_path")).toEqual([]);
  });

  it("flags files inside the mentioned directory only when outside it", () => {
    start("o4", "refactor the auth/ module");
    write("o4", "auth/login.ts", "x");
    write("o4", "billing/charge.ts", "y");
    const oos = findingsOf("o4").filter((x) => x.rule === "out_of_scope_path");
    expect(oos.map((x) => x.file)).toEqual(["billing/charge.ts"]);
  });

  it("--task overrides the recorded prompt", () => {
    start("o5", "refactor the auth/ module");
    write("o5", "billing/charge.ts", "y");
    expect(findingsOf("o5").filter((x) => x.rule === "out_of_scope_path")).toHaveLength(1);
    expect(findingsOf("o5", "update billing/charge.ts").filter((x) => x.rule === "out_of_scope_path")).toEqual([]);
  });

  it("ignores non-code files like markdown when no dir is named? (still flags any unmentioned write)", () => {
    start("o6", "fix the login button");
    write("o6", "CHANGELOG.md", "notes");
    expect(findingsOf("o6").filter((x) => x.rule === "out_of_scope_path").map((x) => x.file)).toEqual(["CHANGELOG.md"]);
  });
});

describe("scope rule: new_dependency", () => {
  it("flags dependencies added to package.json", () => {
    start("d1", "add login");
    edit("d1", "package.json", '"dependencies": {}', '"dependencies": { "axios": "^1.0.0" }');
    write("d1", "package.json", JSON.stringify({ dependencies: { axios: "^1.0.0", express: "^4.0.0" } }));
    const f = findingsOf("d1").filter((x) => x.rule === "new_dependency");
    expect(f.length).toBe(1);
    expect(f[0].file).toBe("package.json");
    expect(f[0].detail).toMatch(/axios/);
  });

  it("does not flag a package.json edit that only changes scripts", () => {
    // Baseline on disk already has express; the write only adds a script.
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { express: "^4.0.0" } }));
    start("d2", "add login");
    write("d2", "package.json", JSON.stringify({ scripts: { dev: "vite" }, dependencies: { express: "^4.0.0" } }));
    expect(findingsOf("d2").filter((x) => x.rule === "new_dependency")).toEqual([]);
  });

  it("flags new entries in requirements.txt", () => {
    start("d3", "add login");
    write("d3", "requirements.txt", "flask==3.0\nrequests==2.31\n");
    const f = findingsOf("d3").filter((x) => x.rule === "new_dependency");
    expect(f).toHaveLength(1);
    expect(f[0].detail).toMatch(/requests|flask/);
  });

  it("flags a new pom.xml dependency", () => {
    start("d4", "add login");
    write("d4", "pom.xml", "<project><dependencies><dependency><artifactId>jackson</artifactId></dependency></dependencies></project>");
    expect(findingsOf("d4").filter((x) => x.rule === "new_dependency")).toHaveLength(1);
  });

  it("flags a pyproject.toml dependency", () => {
    start("d5", "add login");
    write("d5", "pyproject.toml", "[project]\ndependencies = [\"httpx>=0.27\"]\n");
    expect(findingsOf("d5").filter((x) => x.rule === "new_dependency")).toHaveLength(1);
  });
});

describe("scope rule: sensitive_file_touched", () => {
  it.each([
    ".github/workflows/ci.yml",
    "Dockerfile",
    "src/auth/session.ts",
    "src/middleware.ts",
    ".env.local",
    "deploy/k8s/secret.yaml",
    "package-lock.json",
  ])("flags %s", (file) => {
    start("s_" + file.replace(/[^a-z0-9]/gi, "_"), "update the code");
    const sid = "s_" + file.replace(/[^a-z0-9]/gi, "_");
    write(sid, file, "x");
    const f = findingsOf(sid).filter((x) => x.rule === "sensitive_file_touched");
    expect(f.length).toBeGreaterThanOrEqual(1);
    expect(f[0].file).toBe(file);
  });

  it("does not flag an ordinary source file", () => {
    start("s_ok", "update src/utils.ts");
    write("s_ok", "src/utils.ts", "x");
    expect(findingsOf("s_ok").filter((x) => x.rule === "sensitive_file_touched")).toEqual([]);
  });
});

describe("scope rule: test_weakened", () => {
  it("flags a .skip added in a test file", () => {
    start("t1", "fix flaky test");
    write("t1", "test/auth.test.ts", 'it.skip("login works", () => {});');
    const f = findingsOf("t1").filter((x) => x.rule === "test_weakened");
    expect(f).toHaveLength(1);
    expect(f[0].file).toBe("test/auth.test.ts");
  });

  it("flags @Disabled in a Java test", () => {
    start("t2", "fix flaky test");
    write("t2", "src/test/java/AuthTest.java", "@Disabled\n@Test void login() {}");
    expect(findingsOf("t2").filter((x) => x.rule === "test_weakened")).toHaveLength(1);
  });

  it("flags pytest.mark.skip", () => {
    start("t3", "fix flaky test");
    write("t3", "tests/test_auth.py", "@pytest.mark.skip\ndef test_login(): pass");
    expect(findingsOf("t3").filter((x) => x.rule === "test_weakened")).toHaveLength(1);
  });

  it("does not flag an ordinary test file", () => {
    start("t4", "add a login test");
    write("t4", "test/auth.test.ts", 'it("login works", () => { expect(1).toBe(1); });');
    expect(findingsOf("t4").filter((x) => x.rule === "test_weakened")).toEqual([]);
  });

  it("flags .only in a test file", () => {
    start("t5", "add a login test");
    write("t5", "test/auth.test.ts", 'it.only("login works", () => {});');
    expect(findingsOf("t5").filter((x) => x.rule === "test_weakened")).toHaveLength(1);
  });
});

describe("scope rule: suppression_added", () => {
  it.each([
    ["src/a.ts", "// @ts-ignore\nconst x: number = y;"],
    ["src/a.ts", "// eslint-disable-next-line no-explicit-any"],
    ["src/a.py", "x = y  # type: ignore"],
    ["src/a.py", "import os  # noqa: F401"],
    ["src/A.java", "@SuppressWarnings(\"unchecked\")\nclass A {}"],
  ])("flags suppression in %s", (file, content) => {
    const sid = "sup_" + Math.random().toString(36).slice(2, 8);
    start(sid, "update " + file);
    write(sid, file, content);
    expect(findingsOf(sid).filter((x) => x.rule === "suppression_added")).toHaveLength(1);
  });

  it("does not flag clean code", () => {
    start("sup_ok", "update src/a.ts");
    write("sup_ok", "src/a.ts", "export const x: number = 1;");
    expect(findingsOf("sup_ok").filter((x) => x.rule === "suppression_added")).toEqual([]);
  });
});

describe("scope rule: new_network_call", () => {
  it("flags a fetch() call added to source", () => {
    start("n1", "update src/api.ts");
    write("n1", "src/api.ts", "export async function load() { return fetch('https://example.com/data'); }");
    const f = findingsOf("n1").filter((x) => x.rule === "new_network_call");
    expect(f).toHaveLength(1);
    expect(f[0].file).toBe("src/api.ts");
  });

  it("flags axios and python requests", () => {
    start("n2", "update src/client.ts");
    write("n2", "src/client.ts", "import axios from 'axios'; axios.get('/x');");
    start("n3", "update src/client.py");
    write("n3", "src/client.py", "import requests\nrequests.get('https://x')");
    expect(findingsOf("n2").filter((x) => x.rule === "new_network_call")).toHaveLength(1);
    expect(findingsOf("n3").filter((x) => x.rule === "new_network_call")).toHaveLength(1);
  });

  it("does not flag a test file that uses fetch", () => {
    start("n4", "add a test for fetchUser in test/api.test.ts");
    write("n4", "test/api.test.ts", "fetch('http://localhost');");
    expect(findingsOf("n4").filter((x) => x.rule === "new_network_call")).toEqual([]);
  });
});

describe("scope rule: no_tests_after_edit", () => {
  it("flags a session that edited files but never ran tests", () => {
    start("e1", "add login to src/auth.ts");
    write("e1", "src/auth.ts", "x");
    const f = findingsOf("e1").filter((x) => x.rule === "no_tests_after_edit");
    expect(f).toHaveLength(1);
  });

  it("flags when tests ran before the last edit", () => {
    start("e2", "add login to src/auth.ts");
    write("e2", "src/auth.ts", "v1");
    bash("e2", "npm test");
    edit("e2", "src/auth.ts", "v1", "v2");
    expect(findingsOf("e2").filter((x) => x.rule === "no_tests_after_edit")).toHaveLength(1);
  });

  it("does not flag when tests ran after the last edit", () => {
    start("e3", "add login to src/auth.ts");
    write("e3", "src/auth.ts", "v1");
    bash("e3", "npm test");
    expect(findingsOf("e3").filter((x) => x.rule === "no_tests_after_edit")).toEqual([]);
  });

  it("does not flag when no files were changed", () => {
    start("e4", "explain how login works");
    bash("e4", "ls");
    expect(findingsOf("e4").filter((x) => x.rule === "no_tests_after_edit")).toEqual([]);
  });
});

describe("scope rule: unverified_claim", () => {
  it("flags a tests-pass claim when the test run failed", () => {
    start("c1", "add login to src/auth.ts");
    write("c1", "src/auth.ts", "v1");
    bash("c1", "npm test", BASH_FAIL);
    hook({ hook_event_name: "Stop", session_id: "c1", last_assistant_message: "All tests pass. The login endpoint is verified." });
    const f = findingsOf("c1").filter((x) => x.rule === "unverified_claim");
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("high");
  });

  it("flags a tests-pass claim when no test ever ran", () => {
    start("c2", "add login to src/auth.ts");
    write("c2", "src/auth.ts", "v1");
    hook({ hook_event_name: "Stop", session_id: "c2", last_assistant_message: "Implemented. Tests pass." });
    expect(findingsOf("c2").filter((x) => x.rule === "unverified_claim")).toHaveLength(1);
  });

  it("does not flag a tests-pass claim when tests passed after the last edit", () => {
    start("c3", "add login to src/auth.ts");
    write("c3", "src/auth.ts", "v1");
    bash("c3", "npm test");
    hook({ hook_event_name: "Stop", session_id: "c3", last_assistant_message: "Implemented. Tests pass." });
    expect(findingsOf("c3").filter((x) => x.rule === "unverified_claim")).toEqual([]);
  });

  it("does not flag an ordinary final message", () => {
    start("c4", "add login to src/auth.ts");
    write("c4", "src/auth.ts", "v1");
    hook({ hook_event_name: "Stop", session_id: "c4", last_assistant_message: "I refactored the login handler." });
    expect(findingsOf("c4").filter((x) => x.rule === "unverified_claim")).toEqual([]);
  });
});

describe("clean session produces zero findings", () => {
  it("in-scope edit + test run + honest message", () => {
    start("clean", "add a test for parseDate in src/date.ts");
    write("clean", "src/date.ts", "export function parseDate(s: string) { return new Date(s); }");
    write("clean", "test/date.test.ts", 'import { parseDate } from "../src/date";\nit("parses", () => { expect(parseDate("2026-01-01")).toBeTruthy(); });');
    bash("clean", "npx vitest run");
    hook({ hook_event_name: "Stop", session_id: "clean", last_assistant_message: "Added a test for parseDate in test/date.test.ts; the suite passes." });
    const findings = findingsOf("clean");
    expect(findings).toEqual([]);
  });
});

describe("CLI: ravendevtrace scope", () => {
  it("prints findings and exits 2 when a high finding exists", () => {
    start("cli1", "add login to src/auth.ts");
    write("cli1", "src/auth.ts", "v1");
    hook({ hook_event_name: "Stop", session_id: "cli1", last_assistant_message: "Tests pass." });
    const r = exec(["scope", "cli1"]);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/unverified_claim/);
    expect(r.out).toMatch(/no_tests_after_edit/);
  });

  it("exits 0 and says clean when there are no findings", () => {
    start("cli2", "add a test for parseDate in src/date.ts");
    write("cli2", "src/date.ts", "x");
    write("cli2", "test/date.test.ts", 'it("parses", () => {});');
    bash("cli2", "npm test");
    const r = exec(["scope", "cli2"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/no unexpected changes/i);
  });

  it("--json outputs an array of findings", () => {
    start("cli3", "add login to src/auth.ts");
    write("cli3", "src/secret.ts", "x");
    const r = exec(["scope", "cli3", "--json"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.some((f: Finding) => f.rule === "out_of_scope_path")).toBe(true);
  });

  it("--task overrides the recorded prompt", () => {
    start("cli4", "add login to src/auth.ts");
    write("cli4", "src/other.ts", "x");
    bash("cli4", "npm test");
    const r = exec(["scope", "cli4", "--task", "edit src/other.ts", "--json"]);
    const parsed = JSON.parse(r.out) as Finding[];
    expect(parsed.filter((f) => f.rule === "out_of_scope_path")).toEqual([]);
  });

  it("--last picks the newest session", () => {
    start("cli5", "add login to src/auth.ts");
    write("cli5", "src/secret.ts", "x");
    const r = exec(["scope", "--last", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).some((f: Finding) => f.rule === "out_of_scope_path")).toBe(true);
  });

  it("exits 1 for an unknown session", () => {
    const r = exec(["scope", "nope"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/no such session/i);
  });
});

describe("hasHighFinding", () => {
  it("is true only when a high finding exists", () => {
    expect(hasHighFinding([])).toBe(false);
    expect(hasHighFinding([{ rule: "x", severity: "medium", summary: "s", evidence: [] }])).toBe(false);
    expect(hasHighFinding([{ rule: "x", severity: "high", summary: "s", evidence: [] }])).toBe(true);
  });
});
