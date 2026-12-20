import fs from "node:fs";
import crypto from "node:crypto";
import { sessionFile } from "../store/project.js";
import { loadSessionEvents } from "../store/sessions.js";
import { verifyChain, type VerifyResult } from "../store/chain.js";
import { analyzeScope, relPath, looksLikeTestsPassClaim, TEST_CMD_RE, type Finding } from "../detectors/scope.js";
import type { ChainedEvent } from "../schema/events.js";

export type TestStatus = "passed" | "failed" | "not_run";
export type Badge = "verified" | "claimed";

export interface FileSummary {
  path: string;
  additions: number;
  deletions: number;
  writes: number;
  evidenceSeqs: number[];
}

export interface ClaimSummary {
  seq: number;
  text: string;
  kind: string;
  status: Badge;
  evidenceSeqs: number[];
}

export interface DecisionSummary {
  seq: number;
  text: string;
  status: string;
  reason?: string;
}

export interface ApprovalSummary {
  seq: number;
  by: string;
  scope?: string;
}

export interface TestSummary {
  status: TestStatus;
  command?: string;
  evidenceSeqs: number[];
}

export interface ReportModel {
  session: string;
  events: ChainedEvent[];
  verified: boolean;
  verify: VerifyResult;
  sha256: string;
  agent?: string;
  model?: string;
  task: string;
  files: FileSummary[];
  tests: TestSummary;
  claims: ClaimSummary[];
  decisions: DecisionSummary[];
  approvals: ApprovalSummary[];
  findings: Finding[];
}

function sha256File(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function isPassingExit(code: unknown): boolean {
  return code === undefined || code === 0;
}

/**
 * Assemble everything a report needs from a recorded session: events, chain
 * verification, file stats, test status, claims with verification badges,
 * decisions, approvals, and scope findings.
 */
export function buildReport(cwd: string, session: string): ReportModel {
  const file = sessionFile(cwd, session);
  const events = loadSessionEvents(cwd, session);
  const verify = verifyChain(file);

  let agent: string | undefined;
  let model: string | undefined;
  const prompts: string[] = [];
  const filesByPath = new Map<string, FileSummary>();
  const decisions: DecisionSummary[] = [];
  const approvals: ApprovalSummary[] = [];

  for (const e of events) {
    const d = e.data;
    if (typeof d.agent === "string" && !agent) agent = d.agent;
    if (typeof d.model === "string" && !model) model = d.model;

    switch (e.type) {
      case "task.start":
        if (typeof d.prompt === "string") prompts.push(d.prompt);
        break;
      case "file.write": {
        if (typeof d.path !== "string" || !d.path) break;
        const p = relPath(d.path, cwd);
        let f = filesByPath.get(p);
        if (!f) {
          f = { path: p, additions: 0, deletions: 0, writes: 0, evidenceSeqs: [] };
          filesByPath.set(p, f);
        }
        f.writes += 1;
        f.evidenceSeqs.push(e.seq);
        if (typeof d.additions === "number") f.additions += d.additions;
        if (typeof d.deletions === "number") f.deletions += d.deletions;
        break;
      }
      case "decision":
        decisions.push({
          seq: e.seq,
          text: String(d.text ?? ""),
          status: typeof d.status === "string" ? d.status : "recorded",
          reason: typeof d.reason === "string" ? d.reason : undefined,
        });
        break;
      case "approval":
        approvals.push({
          seq: e.seq,
          by: String(d.by ?? "unknown"),
          scope: typeof d.scope === "string" ? d.scope : undefined,
        });
        break;
    }
  }

  // --- Test status: a test run counts only if it happened after the last edit.
  const writes = events.filter((e) => e.type === "file.write");
  const lastWriteSeq = writes.length ? writes[writes.length - 1].seq : undefined;
  const testRuns = events.filter(
    (e) => e.type === "command.run" && typeof e.data.cmd === "string" && TEST_CMD_RE.test(e.data.cmd)
  );
  const relevant = lastWriteSeq === undefined ? testRuns : testRuns.filter((e) => e.seq > lastWriteSeq);
  const passingRelevant = relevant.filter((e) => isPassingExit(e.data.exitCode));

  let tests: TestSummary;
  if (relevant.length === 0) {
    tests = { status: "not_run", evidenceSeqs: [] };
  } else {
    const last = relevant[relevant.length - 1];
    const passed = isPassingExit(last.data.exitCode);
    tests = {
      status: passed ? "passed" : "failed",
      command: typeof last.data.cmd === "string" ? last.data.cmd : undefined,
      evidenceSeqs: relevant.map((e) => e.seq),
    };
  }

  // --- Claims: explicit `claim` events, plus a manual task.stop lastMessage
  //     that isn't already represented by a claim event.
  const claims: ClaimSummary[] = [];
  const claimedTexts = new Set<string>();
  for (const e of events) {
    if (e.type !== "claim") continue;
    const text = String(e.data.text ?? "");
    const kind = typeof e.data.kind === "string" ? e.data.kind : looksLikeTestsPassClaim(text) ? "tests_pass" : "statement";
    const backed = kind === "tests_pass" && tests.status === "passed";
    claims.push({
      seq: e.seq,
      text,
      kind,
      status: backed ? "verified" : "claimed",
      evidenceSeqs: backed ? passingRelevant.map((r) => r.seq) : [],
    });
    claimedTexts.add(text);
  }
  for (const e of events) {
    if (e.type !== "task.stop" || typeof e.data.lastMessage !== "string") continue;
    const text = e.data.lastMessage;
    if (claimedTexts.has(text) || !looksLikeTestsPassClaim(text)) continue;
    const backed = tests.status === "passed";
    claims.push({
      seq: e.seq,
      text,
      kind: "tests_pass",
      status: backed ? "verified" : "claimed",
      evidenceSeqs: backed ? passingRelevant.map((r) => r.seq) : [],
    });
    claimedTexts.add(text);
  }

  const findings = analyzeScope(events, { cwd });

  return {
    session,
    events,
    verified: verify.ok,
    verify,
    sha256: fs.existsSync(file) ? sha256File(file) : "",
    agent,
    model,
    task: prompts.join("\n"),
    files: [...filesByPath.values()],
    tests,
    claims,
    decisions,
    approvals,
    findings,
  };
}
