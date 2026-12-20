import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { readChain, verifyChain } from "../src/store/chain.js";
import {
  recordDecision,
  searchDecisions,
  getConstraints,
  listRecentFindings,
  LEDGER_SESSION,
} from "../src/store/ledger.js";

let dir: string;
let logs: string[];

function exec(args: string[], cwd = dir): { code: number; out: string } {
  logs = [];
  const code = run(args, { cwd, out: (s) => logs.push(s), err: (s) => logs.push(s) });
  return { code, out: logs.join("\n") };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-ledger-"));
  exec(["init"]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("recordDecision", () => {
  it("appends a decision event to the ledger session", () => {
    const r = recordDecision(dir, {
      text: "Session-based auth",
      status: "rejected",
      reason: "Stateless requirement / mobile clients",
      path: "src/auth/",
    });
    expect(r.ok).toBe(true);
    expect(r.duplicate).toBe(false);
    expect(r.session).toBe(LEDGER_SESSION);

    const f = path.join(dir, ".ravendevtrace", "sessions", `${LEDGER_SESSION}.jsonl`);
    const events = readChain(f);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("decision");
    expect(events[0].data).toMatchObject({
      text: "Session-based auth",
      status: "rejected",
      reason: "Stateless requirement / mobile clients",
      path: "src/auth/",
    });
    expect(verifyChain(f).ok).toBe(true);
  });

  it("is idempotent for the same text + status", () => {
    const a = recordDecision(dir, { text: "JWT auth", status: "selected", reason: "stateless" });
    const b = recordDecision(dir, { text: "JWT auth", status: "selected", reason: "stateless" });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(b.duplicate).toBe(true);
    expect(b.seq).toBe(a.seq);
    const f = path.join(dir, ".ravendevtrace", "sessions", `${LEDGER_SESSION}.jsonl`);
    expect(readChain(f)).toHaveLength(1);
  });

  it("allows the same text with a different status", () => {
    recordDecision(dir, { text: "JWT auth", status: "rejected", reason: "too complex" });
    const r = recordDecision(dir, { text: "JWT auth", status: "selected", reason: "reconsidered" });
    expect(r.duplicate).toBe(false);
  });

  it("rejects empty text or an unknown status", () => {
    expect(recordDecision(dir, { text: "", status: "rejected", reason: "x" }).ok).toBe(false);
    expect(recordDecision(dir, { text: "x", status: "maybe" as any, reason: "x" }).ok).toBe(false);
  });

  it("fails cleanly when the project is not initialized", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-uninit-"));
    try {
      const r = recordDecision(other, { text: "x", status: "rejected", reason: "y" });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/init/i);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("searchDecisions", () => {
  beforeEach(() => {
    recordDecision(dir, { text: "Session-based auth", status: "rejected", reason: "Stateless requirement / mobile clients", path: "src/auth/" });
    recordDecision(dir, { text: "JWT auth", status: "selected", reason: "Stateless and works for mobile clients", path: "src/auth/" });
    recordDecision(dir, { text: "Postgres over MySQL", status: "selected", reason: "JSONB support", path: "src/db/" });
  });

  it("returns all decisions when the query is empty", () => {
    const res = searchDecisions(dir, {});
    expect(res).toHaveLength(3);
    expect(res.map((d) => d.text).sort()).toEqual(["JWT auth", "Postgres over MySQL", "Session-based auth"]);
    for (const d of res) {
      expect(d.session).toBe(LEDGER_SESSION);
      expect(typeof d.seq).toBe("number");
      expect(typeof d.ts).toBe("string");
    }
  });

  it("supports substring matching (case-insensitive)", () => {
    const res = searchDecisions(dir, { query: "session" });
    expect(res.map((d) => d.text)).toEqual(["Session-based auth"]);
  });

  it("supports token-overlap matching across text and reason", () => {
    const res = searchDecisions(dir, { query: "stateless mobile clients" });
    expect(res.map((d) => d.text).sort()).toEqual(["JWT auth", "Session-based auth"]);
  });

  it("filters by status and path", () => {
    expect(searchDecisions(dir, { status: "rejected" }).map((d) => d.text)).toEqual(["Session-based auth"]);
    expect(searchDecisions(dir, { path: "src/auth/" }).map((d) => d.text).sort()).toEqual(["JWT auth", "Session-based auth"]);
  });

  it("ranks better matches first", () => {
    const res = searchDecisions(dir, { query: "JWT auth stateless" });
    expect(res[0].text).toBe("JWT auth");
  });

  it("respects limit", () => {
    expect(searchDecisions(dir, { limit: 1 })).toHaveLength(1);
  });

  it("also finds decisions recorded in ordinary sessions", () => {
    exec(["log", "--session", "s1", "--type", "task.start", "--data", '{"prompt":"auth"}']);
    exec(["log", "--session", "s1", "--type", "decision", "--data", '{"text":"OAuth PKCE","status":"rejected","reason":"no identity provider"}']);
    const res = searchDecisions(dir, { query: "oauth" });
    expect(res).toHaveLength(1);
    expect(res[0].session).toBe("s1");
  });

  it("returns an empty list when nothing matches", () => {
    expect(searchDecisions(dir, { query: "kubernetes" })).toEqual([]);
  });
});

describe("getConstraints", () => {
  beforeEach(() => {
    recordDecision(dir, { text: "Session-based auth", status: "rejected", reason: "Stateless requirement", path: "src/auth/" });
    recordDecision(dir, { text: "JWT auth", status: "selected", reason: "Stateless", path: "src/auth/" });
    recordDecision(dir, { text: "No new ORM", status: "rejected", reason: "stick with raw SQL" });
    exec(["log", "--session", "s1", "--type", "approval", "--data", '{"by":"alice","scope":"src/auth/"}']);
  });

  it("returns path-relevant rejections plus global (pathless) ones", () => {
    const res = getConstraints(dir, { path: "src/auth/login.ts" });
    const texts = res.filter((c) => c.kind === "rejected").map((c) => c.text).sort();
    expect(texts).toEqual(["No new ORM", "Session-based auth"]);
  });

  it("excludes decisions scoped to unrelated directories", () => {
    recordDecision(dir, { text: "No Redis", status: "rejected", reason: "ops burden", path: "src/cache/" });
    const res = getConstraints(dir, { path: "src/auth/login.ts" });
    expect(res.some((c) => c.text === "No Redis")).toBe(false);
  });

  it("returns all rejections and approvals when no path is given", () => {
    const res = getConstraints(dir, {});
    expect(res.filter((c) => c.kind === "rejected")).toHaveLength(2);
    expect(res.filter((c) => c.kind === "approved")).toHaveLength(1);
    expect(res.find((c) => c.kind === "approved")).toMatchObject({ by: "alice", scope: "src/auth/" });
  });

  it("does not include selected decisions as constraints", () => {
    const res = getConstraints(dir, { path: "src/auth/login.ts" });
    expect(res.some((c) => c.text === "JWT auth")).toBe(false);
  });
});

describe("listRecentFindings", () => {
  it("runs the scope detector over recorded sessions and stamps session + ts", () => {
    exec(["log", "--session", "s1", "--type", "task.start", "--data", '{"prompt":"add test for parseDate in src/date.ts"}']);
    exec(["log", "--session", "s1", "--type", "file.write", "--data", '{"path":"src/analytics.ts","content":"fetch(\\"https://x\\")"}']);
    exec(["log", "--session", "s1", "--type", "claim", "--data", '{"kind":"tests_pass","text":"All tests pass."}']);

    const res = listRecentFindings(dir, {});
    const rules = res.map((f) => f.rule);
    expect(rules).toContain("out_of_scope_path");
    expect(rules).toContain("unverified_claim");
    for (const f of res) {
      expect(f.session).toBe("s1");
      expect(typeof f.ts).toBe("string");
      expect(Array.isArray(f.evidence)).toBe(true);
    }
  });

  it("filters by since timestamp", () => {
    exec(["log", "--session", "old", "--type", "task.start", "--data", '{"prompt":"edit src/a.ts"}']);
    exec(["log", "--session", "old", "--type", "file.write", "--data", '{"path":"src/other.ts","content":"x"}']);
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(listRecentFindings(dir, { since: future })).toEqual([]);
    const past = new Date(Date.now() - 60_000).toISOString();
    expect(listRecentFindings(dir, { since: past }).length).toBeGreaterThan(0);
  });

  it("returns an empty list when there are no sessions", () => {
    expect(listRecentFindings(dir, {})).toEqual([]);
  });
});

describe("CLI: ravendevtrace decision", () => {
  it("decision add --rejected records a rejection with reason and path", () => {
    const r = exec(["decision", "add", "--rejected", "Session-based auth", "--reason", "Stateless requirement / mobile clients", "--path", "src/auth/"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/rejected/i);
    const f = path.join(dir, ".ravendevtrace", "sessions", `${LEDGER_SESSION}.jsonl`);
    const events = readChain(f);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ status: "rejected", text: "Session-based auth", reason: "Stateless requirement / mobile clients", path: "src/auth/" });
    expect(verifyChain(f).ok).toBe(true);
  });

  it("decision add --selected records a selection", () => {
    const r = exec(["decision", "add", "--selected", "JWT auth", "--reason", "Stateless", "--path", "src/auth/"]);
    expect(r.code).toBe(0);
    expect(readChain(path.join(dir, ".ravendevtrace", "sessions", `${LEDGER_SESSION}.jsonl`))[0].data.status).toBe("selected");
  });

  it("errors with exit 2 when neither --rejected nor --selected is given, or both are", () => {
    expect(exec(["decision", "add", "--reason", "x"]).code).toBe(2);
    expect(exec(["decision", "add", "--rejected", "a", "--selected", "b"]).code).toBe(2);
    expect(exec(["decision", "add", "--rejected"]).code).toBe(2);
  });

  it("exits 1 when not initialized", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-uninit-"));
    try {
      expect(exec(["decision", "add", "--rejected", "x", "--reason", "y"], other).code).toBe(1);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("decision list prints recorded decisions and --json returns them", () => {
    exec(["decision", "add", "--rejected", "Session-based auth", "--reason", "stateless", "--path", "src/auth/"]);
    exec(["decision", "add", "--selected", "JWT auth", "--reason", "stateless", "--path", "src/auth/"]);
    const text = exec(["decision", "list"]);
    expect(text.code).toBe(0);
    expect(text.out).toMatch(/rejected.*Session-based auth.*stateless/);
    expect(text.out).toMatch(/selected.*JWT auth/);
    const json = exec(["decision", "list", "--json"]);
    expect(JSON.parse(json.out)).toHaveLength(2);
  });

  it("decision list supports --query and --status", () => {
    exec(["decision", "add", "--rejected", "Session-based auth", "--reason", "stateless"]);
    exec(["decision", "add", "--selected", "JWT auth", "--reason", "stateless"]);
    const q = exec(["decision", "list", "--query", "session", "--json"]);
    expect(JSON.parse(q.out).map((d: any) => d.text)).toEqual(["Session-based auth"]);
    const s = exec(["decision", "list", "--status", "rejected", "--json"]);
    expect(JSON.parse(s.out)).toHaveLength(1);
  });

  it("exits 2 on an unknown decision subcommand", () => {
    expect(exec(["decision", "nope"]).code).toBe(2);
  });
});
