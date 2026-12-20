import fs from "node:fs";
import type { Severity } from "../detectors/scope.js";
import type { ReportModel } from "../report/model.js";

export interface PolicyWhen {
  path_matches?: string[];
}

export interface PolicyRequire {
  human_approval?: boolean;
  tests_passed_after_last_edit?: boolean;
}

export interface PolicyForbid {
  rule: string;
}

export interface PolicyRule {
  id: string;
  when?: PolicyWhen;
  forbid?: PolicyForbid;
  require?: PolicyRequire;
  severity?: Severity;
}

export interface Policy {
  version: number;
  rules: PolicyRule[];
}

export type LoadPolicyResult = { ok: true; policy: Policy } | { ok: false; error: string };

export interface PolicyViolation {
  rule: string;
  severity: Severity;
  session: string;
  file?: string;
  message: string;
  evidence: number[];
}

const SEVERITIES: Severity[] = ["low", "medium", "high"];

/** Validate a parsed policy document (JSON-first policy format, version 1). */
export function validatePolicy(value: unknown): LoadPolicyResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "Policy must be a JSON object." };
  }
  const v = value as Record<string, unknown>;
  if (v.version !== 1) return { ok: false, error: "Policy version must be 1." };
  if (!Array.isArray(v.rules)) return { ok: false, error: "Policy must have a `rules` array." };

  const seen = new Set<string>();
  const rules: PolicyRule[] = [];

  for (let i = 0; i < v.rules.length; i++) {
    const raw = v.rules[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: `Rule ${i + 1} must be an object.` };
    }
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id.trim().length === 0) {
      return { ok: false, error: `Rule ${i + 1} is missing an id.` };
    }
    const id = r.id;
    if (seen.has(id)) return { ok: false, error: `Duplicate rule id: ${id}` };
    seen.add(id);

    if (r.severity !== undefined && !SEVERITIES.includes(r.severity as Severity)) {
      return { ok: false, error: `Rule ${id}: severity must be low, medium or high.` };
    }

    let when: PolicyWhen | undefined;
    if (r.when !== undefined) {
      if (!r.when || typeof r.when !== "object" || Array.isArray(r.when)) {
        return { ok: false, error: `Rule ${id}: when must be an object.` };
      }
      const w = r.when as Record<string, unknown>;
      for (const k of Object.keys(w)) {
        if (k !== "path_matches") return { ok: false, error: `Rule ${id}: unknown when key: ${k}` };
      }
      if (w.path_matches !== undefined) {
        if (!Array.isArray(w.path_matches) || w.path_matches.some((p) => typeof p !== "string")) {
          return { ok: false, error: `Rule ${id}: when.path_matches must be an array of strings.` };
        }
        when = { path_matches: w.path_matches as string[] };
      } else {
        when = {};
      }
    }

    const hasForbid = r.forbid !== undefined;
    const hasRequire = r.require !== undefined;
    if (!hasForbid && !hasRequire) return { ok: false, error: `Rule ${id}: needs forbid or require.` };

    let forbid: PolicyForbid | undefined;
    if (hasForbid) {
      if (!r.forbid || typeof r.forbid !== "object" || Array.isArray(r.forbid)) {
        return { ok: false, error: `Rule ${id}: forbid must be an object.` };
      }
      const f = r.forbid as Record<string, unknown>;
      if (typeof f.rule !== "string" || f.rule.trim().length === 0) {
        return { ok: false, error: `Rule ${id}: forbid.rule must be a non-empty string.` };
      }
      forbid = { rule: f.rule };
    }

    let require: PolicyRequire | undefined;
    if (hasRequire) {
      if (!r.require || typeof r.require !== "object" || Array.isArray(r.require)) {
        return { ok: false, error: `Rule ${id}: require must be an object.` };
      }
      const q = r.require as Record<string, unknown>;
      require = {};
      for (const [k, val] of Object.entries(q)) {
        if (k !== "human_approval" && k !== "tests_passed_after_last_edit") {
          return { ok: false, error: `Rule ${id}: unknown requirement: ${k}` };
        }
        if (typeof val !== "boolean") {
          return { ok: false, error: `Rule ${id}: require.${k} must be true or false.` };
        }
        if (k === "human_approval") require.human_approval = val;
        else require.tests_passed_after_last_edit = val;
      }
    }

    const rule: PolicyRule = { id };
    if (when !== undefined) rule.when = when;
    if (forbid !== undefined) rule.forbid = forbid;
    if (require !== undefined) rule.require = require;
    if (r.severity !== undefined) rule.severity = r.severity as Severity;
    rules.push(rule);
  }

  return { ok: true, policy: { version: 1, rules } };
}

/** Read and validate a JSON policy file. */
export function loadPolicy(file: string): LoadPolicyResult {
  if (!fs.existsSync(file)) return { ok: false, error: `Policy file not found: ${file}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { ok: false, error: `Policy file is not valid JSON: ${(e as Error).message}` };
  }
  return validatePolicy(parsed);
}

/** Convert a glob (`**`, `*`, `?`) to an anchored RegExp over POSIX paths. */
export function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/\\/g, "/");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp("^" + re + "$");
}

export function pathMatches(p: string, globs: string[]): boolean {
  const normalized = p.replace(/\\/g, "/").replace(/^\.\//, "");
  return globs.some((g) => globToRegExp(g).test(normalized));
}

/**
 * Evaluate a policy against one session's report. Rules default to `high`
 * severity; lower severities are advisory.
 */
export function evaluatePolicy(report: ReportModel, policy: Policy): PolicyViolation[] {
  const violations: PolicyViolation[] = [];
  const lastWriteSeq = report.files.length
    ? Math.max(...report.files.flatMap((f) => f.evidenceSeqs))
    : undefined;

  for (const rule of policy.rules) {
    const severity: Severity = rule.severity ?? "high";
    const globs = rule.when?.path_matches;

    if (rule.forbid) {
      for (const f of report.findings) {
        if (f.rule !== rule.forbid.rule) continue;
        if (globs) {
          if (!f.file || !pathMatches(f.file, globs)) continue;
        }
        violations.push({
          rule: rule.id,
          severity,
          session: report.session,
          file: f.file,
          message: `forbidden finding ${f.rule}: ${f.detail}`,
          evidence: f.evidence,
        });
      }
    }

    if (rule.require) {
      let targets: Array<{ file?: string; evidence: number[] }>;
      if (globs) {
        targets = report.files
          .filter((f) => pathMatches(f.path, globs))
          .map((f) => ({
            file: f.path,
            evidence: f.evidenceSeqs.length ? [f.evidenceSeqs[f.evidenceSeqs.length - 1]] : [],
          }));
        if (targets.length === 0) continue;
      } else {
        targets = [{ file: undefined, evidence: lastWriteSeq !== undefined ? [lastWriteSeq] : [] }];
      }

      for (const t of targets) {
        const where = t.file ? `${t.file}: ` : "";
        if (rule.require.human_approval && report.approvals.length === 0) {
          violations.push({
            rule: rule.id,
            severity,
            session: report.session,
            file: t.file,
            message: `${where}human approval required — none recorded`,
            evidence: t.evidence,
          });
        }
        if (rule.require.tests_passed_after_last_edit && report.tests.status !== "passed") {
          violations.push({
            rule: rule.id,
            severity,
            session: report.session,
            file: t.file,
            message: `${where}tests must pass after the last edit (status: ${report.tests.status})`,
            evidence: t.evidence,
          });
        }
      }
    }
  }

  return violations;
}

/** True when any violation is severe enough to fail the check. */
export function hasBlockingViolation(violations: PolicyViolation[]): boolean {
  return violations.some((v) => v.severity === "high");
}
