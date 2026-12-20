import fs from "node:fs";
import { appendEvent, readChain } from "./chain.js";
import { isInitialized, sessionFile } from "./project.js";
import { listSessions } from "./sessions.js";
import { analyzeScope, toPosix, type Finding } from "../detectors/scope.js";
import type { ChainedEvent } from "../schema/events.js";

/** Session file that stores project-level decisions recorded via the ledger. */
export const LEDGER_SESSION = "decisions";

export type DecisionStatus = "selected" | "rejected";
export const DECISION_STATUSES: DecisionStatus[] = ["selected", "rejected"];

export interface DecisionRecord {
  session: string;
  seq: number;
  ts: string;
  text: string;
  status: DecisionStatus;
  reason: string;
  path?: string;
}

export interface DecisionInput {
  text: string;
  status: DecisionStatus;
  reason: string;
  path?: string;
}

export type RecordResult =
  | { ok: true; seq: number; duplicate: boolean; session: string }
  | { ok: false; error: string };

function isDecisionStatus(s: unknown): s is DecisionStatus {
  return s === "selected" || s === "rejected";
}

function decisionFromEvent(session: string, e: ChainedEvent): DecisionRecord | null {
  if (e.type !== "decision") return null;
  const d = e.data;
  const status = d.status === "selected" || d.status === "rejected" ? d.status : null;
  if (!status) return null;
  return {
    session,
    seq: e.seq,
    ts: e.ts,
    text: String(d.text ?? ""),
    status,
    reason: typeof d.reason === "string" ? d.reason : "",
    path: typeof d.path === "string" && d.path.length > 0 ? d.path : undefined,
  };
}

interface SessionEvents {
  session: string;
  events: ChainedEvent[];
}

function readAllSessions(cwd: string): SessionEvents[] {
  const out: SessionEvents[] = [];
  for (const info of listSessions(cwd)) {
    try {
      out.push({ session: info.session, events: readChain(info.file) });
    } catch {
      /* skip unreadable/corrupt session files */
    }
  }
  return out;
}

export function allDecisions(cwd: string): DecisionRecord[] {
  const out: DecisionRecord[] = [];
  for (const { session, events } of readAllSessions(cwd)) {
    for (const e of events) {
      const rec = decisionFromEvent(session, e);
      if (rec) out.push(rec);
    }
  }
  return out;
}

/**
 * Append a decision to the project ledger session. Idempotent: recording the
 * same text with the same status returns the existing entry.
 */
export function recordDecision(cwd: string, input: Partial<DecisionInput>): RecordResult {
  if (!isInitialized(cwd)) {
    return { ok: false, error: "No .ravendevtrace project found here. Run `ravendevtrace init` first." };
  }
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) return { ok: false, error: "text is required" };
  if (!isDecisionStatus(input.status)) {
    return { ok: false, error: `status must be one of: ${DECISION_STATUSES.join(", ")}` };
  }
  const status = input.status;
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  const p = typeof input.path === "string" && input.path.trim().length > 0 ? input.path.trim() : undefined;

  const file = sessionFile(cwd, LEDGER_SESSION);
  for (const e of readChain(file)) {
    const rec = decisionFromEvent(LEDGER_SESSION, e);
    if (rec && rec.text === text && rec.status === status) {
      return { ok: true, seq: rec.seq, duplicate: true, session: LEDGER_SESSION };
    }
  }

  const ev = appendEvent(file, {
    session: LEDGER_SESSION,
    type: "decision",
    data: { text, status, reason, path: p, source: "ledger" },
  });
  return { ok: true, seq: ev.seq, duplicate: false, session: LEDGER_SESSION };
}

export interface SearchOptions {
  query?: string;
  status?: DecisionStatus;
  path?: string;
  limit?: number;
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0 && t !== "a" && t !== "the" && t !== "to" && t !== "of" && t !== "in" && t !== "and" && t !== "for" && t !== "with" && t !== "on");
}

function matchesPath(decisionPath: string | undefined, queryPath: string): boolean {
  // A decision without a path is global and matches every path.
  if (!decisionPath) return true;
  const dp = toPosix(decisionPath).replace(/^\.\//, "").replace(/\/+$/, "");
  const qp = toPosix(queryPath).replace(/^\.\//, "").replace(/\/+$/, "");
  if (!dp) return true;
  return qp === dp || qp.startsWith(dp + "/") || qp.includes("/" + dp + "/") || qp.endsWith("/" + dp);
}

/**
 * Search recorded decisions. Simple, dependency-free ranking: exact substring
 * match of the full query scores highest; otherwise the number of query tokens
 * found in text + reason. Newest first on ties.
 */
export function searchDecisions(cwd: string, opts: SearchOptions = {}): DecisionRecord[] {
  const query = typeof opts.query === "string" ? opts.query.trim() : "";
  const qLower = query.toLowerCase();
  const tokens = tokenize(query);
  const limit = typeof opts.limit === "number" && opts.limit > 0 ? Math.floor(opts.limit) : 20;

  let records = allDecisions(cwd);
  if (opts.status !== undefined) records = records.filter((r) => r.status === opts.status);
  if (opts.path !== undefined) records = records.filter((r) => matchesPath(r.path, opts.path!));

  let scored: Array<{ rec: DecisionRecord; score: number }>;
  if (!query) {
    scored = records.map((rec) => ({ rec, score: 0 }));
  } else {
    scored = [];
    for (const rec of records) {
      const hay = `${rec.text} ${rec.reason}`.toLowerCase();
      let score = 0;
      if (hay.includes(qLower)) score += 100;
      for (const t of tokens) {
        if (hay.includes(t)) score += 1;
      }
      if (rec.text.toLowerCase().includes(qLower)) score += 10;
      if (score > 0) scored.push({ rec, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.rec.ts.localeCompare(a.rec.ts) || b.rec.seq - a.rec.seq);
  return scored.slice(0, limit).map((s) => s.rec);
}

export interface Constraint {
  kind: "rejected" | "approved";
  text?: string;
  reason?: string;
  path?: string;
  by?: string;
  scope?: string;
  session: string;
  seq: number;
  ts: string;
}

/**
 * Constraints relevant to a path: rejected approaches (global ones + those
 * scoped to a matching directory) and human approvals. With no path, returns
 * every rejection and approval.
 */
export function getConstraints(cwd: string, opts: { path?: string } = {}): Constraint[] {
  const p = opts.path;
  const out: Constraint[] = [];

  for (const { session, events } of readAllSessions(cwd)) {
    for (const e of events) {
      if (e.type === "decision") {
        const rec = decisionFromEvent(session, e);
        if (!rec || rec.status !== "rejected") continue;
        if (p !== undefined && !matchesPath(rec.path, p)) continue;
        out.push({ kind: "rejected", text: rec.text, reason: rec.reason, path: rec.path, session, seq: e.seq, ts: e.ts });
      } else if (e.type === "approval") {
        const scope = typeof e.data.scope === "string" && e.data.scope.length > 0 ? e.data.scope : undefined;
        if (p !== undefined && scope !== undefined && !matchesPath(scope, p)) continue;
        out.push({ kind: "approved", by: String(e.data.by ?? "unknown"), scope, session, seq: e.seq, ts: e.ts });
      }
    }
  }
  out.sort((a, b) => b.ts.localeCompare(a.ts));
  return out;
}

export interface RecentFinding extends Finding {
  session: string;
  ts: string;
}

/**
 * Run the scope detector over recorded sessions and return the most recent
 * findings across the project.
 */
export function listRecentFindings(cwd: string, opts: { since?: string; limit?: number } = {}): RecentFinding[] {
  const since = typeof opts.since === "string" && opts.since.length > 0 ? opts.since : undefined;
  const limit = typeof opts.limit === "number" && opts.limit > 0 ? Math.floor(opts.limit) : 50;
  const out: RecentFinding[] = [];

  for (const { session, events } of readAllSessions(cwd)) {
    if (events.length === 0) continue;
    if (session === LEDGER_SESSION) continue;
    const findings = analyzeScope(events, { cwd });
    if (findings.length === 0) continue;
    const bySeq = new Map(events.map((e) => [e.seq, e]));
    const firstTs = events[0].ts;
    const lastTs = events[events.length - 1].ts;
    for (const f of findings) {
      const firstEv = f.evidence.length ? bySeq.get(f.evidence[0]) : undefined;
      const evTs = firstEv?.ts ?? firstTs;
      // The finding is as recent as the latest relevant event (the finding's
      // last evidence event, or the session end).
      const lastEvidence = f.evidence.length ? bySeq.get(f.evidence[f.evidence.length - 1]) : undefined;
      const ts = lastEvidence?.ts ?? evTs;
      if (since && ts < since && lastTs < since) continue;
      out.push({ ...f, session, ts });
    }
  }
  out.sort((a, b) => b.ts.localeCompare(a.ts));
  return out.slice(0, limit);
}
