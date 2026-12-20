import fs from "node:fs";
import path from "node:path";
import type { ChainedEvent } from "../schema/events.js";

export type Severity = "low" | "medium" | "high";

export interface Finding {
  rule: string;
  severity: Severity;
  file?: string;
  detail: string;
  summary: string;
  /** Event `seq` numbers that prove this finding. */
  evidence: number[];
}

export function hasHighFinding(findings: Finding[]): boolean {
  return findings.some((f) => f.severity === "high");
}

// ---------------------------------------------------------------------------
// Task scope extraction
// ---------------------------------------------------------------------------

const KNOWN_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "md", "py", "java", "kt", "xml", "toml", "txt",
  "yml", "yaml", "go", "rs", "rb", "c", "h", "cpp", "hpp", "cs", "php", "html", "css", "scss",
  "sql", "sh", "lock", "env", "ini", "cfg", "gradle", "vue", "svelte", "ipynb", "csv", "parquet",
]);

export interface Scope {
  paths: string[];
  dirs: string[];
}

export function extractScope(task: string): Scope {
  const paths = new Set<string>();
  const dirs = new Set<string>();

  // Directory tokens like `auth/` or `src/auth/` — but not the parent directory
  // of a file token (e.g. `src/date.ts` must not add `src/`).
  const dirTokens: string[] = [];
  for (const m of task.matchAll(/(?:^|[\s`"'(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/)/g)) {
    dirTokens.push(m[1]);
  }

  // File tokens like `src/date.ts`, `README.md`, `package.json`
  for (const m of task.matchAll(/(?:^|[\s`"'(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.([A-Za-z][A-Za-z0-9]{0,7}))(?=$|[\s`"'),.;:!?])/g)) {
    const full = m[1];
    const ext = m[2].toLowerCase();
    if (KNOWN_EXTS.has(ext)) paths.add(full);
  }

  for (const d of dirTokens) {
    if (![...paths].some((p) => p.startsWith(d))) dirs.add(d);
  }

  return { paths: [...paths], dirs: [...dirs] };
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

export function relPath(p: string, cwd: string): string {
  let n = toPosix(p);
  const base = toPosix(cwd).replace(/\/+$/, "");
  if (base && (n === base || n.startsWith(base + "/"))) n = n.slice(base.length + 1);
  return n.replace(/^\.\//, "");
}

export function isTestPath(p: string): boolean {
  const n = toPosix(p);
  return (
    /(^|\/)(tests?|__tests__|spec)\//i.test(n) ||
    /\.(test|spec)\.[a-z0-9]+$/i.test(n) ||
    /_test\.(py|go)$/i.test(n) ||
    /(^|\/)test_[^/]+\.py$/i.test(n) ||
    /Tests?\.(java|cs|kt)$/.test(n)
  );
}

function inScope(p: string, scope: Scope): boolean {
  if (isTestPath(p)) return true;
  for (const sp of scope.paths) {
    if (p === sp || p.endsWith("/" + sp)) return true;
  }
  for (const d of scope.dirs) {
    const bare = d.replace(/\/$/, "");
    if (p.startsWith(d) || p.includes("/" + d) || p === bare) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Content rules
// ---------------------------------------------------------------------------

const TEST_WEAKENED_RE =
  /(\.skip\s*\(|\bxit\s*\(|\bxdescribe\s*\(|\.only\s*\(|@Disabled\b|@Ignore\b|pytest\.mark\.skip|unittest\.skip|\btest\.skip\b|\bdescribe\.skip\b)/;

const SUPPRESSION_RE =
  /(@ts-ignore|@ts-expect-error|@ts-nocheck|eslint-disable|#\s*type:\s*ignore|#\s*noqa\b|@SuppressWarnings|#\[allow\(|\/\/\s*nolint|pragma:\s*no\s*cover)/i;

const NETWORK_RE =
  /(\bfetch\s*\(|\baxios\b|\brequests\.(get|post|put|delete|patch|request|Session)\b|\burllib\.request\b|\bhttp\.(Get|Post|NewRequest)\b|\bHttpClient\b|\bHttpURLConnection\b)/;

const SENSITIVE_PATH_RES: RegExp[] = [
  /(^|\/)\.github\//i,
  /(^|\/)Dockerfile/i,
  /(^|\/)docker-compose/i,
  /(^|\/)\.gitlab-ci/i,
  /(^|\/)\.circleci\//i,
  /(^|\/)(auth|authn|authz|oauth|permissions?|security|middleware)(\/|\.|$)/i,
  /(^|\/)\.env/i,
  /(^|\/)secrets?(\/|\.|$)/i,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|go\.sum|Gemfile\.lock)$/i,
];

export const TEST_CMD_RE =
  /\b(vitest|jest|mocha|ava|tap|npm\s+(run\s+)?test|yarn\s+(run\s+)?test|pnpm\s+(run\s+)?test|bun\s+test|pytest|py\.test|tox|unittest|mvn\s+([^\s]+\s+)*test|gradle(w)?\s+test|go\s+test|cargo\s+test|dotnet\s+test|rspec|rake\s+test|phpunit|ctest|make\s+test|npx\s+(vitest|jest)|node\s+--test)\b/i;

const CLAIM_TESTS_PASS_RE =
  /\btests?\s+(?:all\s+)?(?:pass|passed|passing)\b|\ball\s+tests?\s+pass\b|\bsuite\s+pass(?:es|ed)?\b|\ball\s+green\b|\btests?\s+are\s+passing\b|\bverified\b/i;

export function looksLikeTestsPassClaim(text: string): boolean {
  return CLAIM_TESTS_PASS_RE.test(text);
}

function readBaseline(cwd: string, rel: string): string | null {
  try {
    const f = path.join(cwd, rel);
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return fs.readFileSync(f, "utf8");
  } catch {
    /* ignore */
  }
  return null;
}

function packageJsonDeps(content: string): string[] | null {
  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== "object") return null;
    const keys = new Set<string>();
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const block = (parsed as Record<string, unknown>)[field];
      if (block && typeof block === "object" && !Array.isArray(block)) {
        for (const k of Object.keys(block as Record<string, unknown>)) keys.add(k);
      }
    }
    return [...keys];
  } catch {
    return null;
  }
}

function requirementLines(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
}

// ---------------------------------------------------------------------------
// Main analysis
// ---------------------------------------------------------------------------

export interface ScopeOptions {
  cwd: string;
  /** Override the recorded task prompt. */
  task?: string;
}

export function analyzeScope(events: ChainedEvent[], opts: ScopeOptions): Finding[] {
  const findings: Finding[] = [];

  // --- Task description: explicit override, else every recorded prompt -------
  const prompts = events.filter((e) => e.type === "task.start").map((e) => String(e.data.prompt ?? ""));
  const taskText = opts.task !== undefined ? opts.task : prompts.join("\n");
  const scope = extractScope(taskText);

  // --- File writes -----------------------------------------------------------
  const writes = events.filter((e) => e.type === "file.write");
  const seenOutOfScope = new Set<string>();
  const seenSensitive = new Set<string>();
  const seenDeps = new Set<string>();

  for (const e of writes) {
    const raw = typeof e.data.path === "string" ? e.data.path : "";
    if (!raw) continue;
    const p = relPath(raw, opts.cwd);
    const content = typeof e.data.content === "string" ? e.data.content : "";

    // out_of_scope_path
    if (!inScope(p, scope) && !seenOutOfScope.has(p)) {
      seenOutOfScope.add(p);
      findings.push({
        rule: "out_of_scope_path",
        severity: "medium",
        file: p,
        detail: "file changed but not mentioned in the task",
        summary: `Out-of-scope file: ${p}`,
        evidence: [e.seq],
      });
    }

    // sensitive_file_touched
    if (SENSITIVE_PATH_RES.some((re) => re.test(p)) && !seenSensitive.has(p)) {
      seenSensitive.add(p);
      findings.push({
        rule: "sensitive_file_touched",
        severity: "medium",
        file: p,
        detail: "CI, auth, environment, secret or lock file touched",
        summary: `Sensitive file touched: ${p}`,
        evidence: [e.seq],
      });
    }

    if (!content) continue;

    // new_dependency
    const base = p.split("/").pop()!.toLowerCase();
    if (base === "package.json") {
      const deps = packageJsonDeps(content);
      if (deps && deps.length > 0) {
        const before = readBaseline(opts.cwd, p);
        const prev = before ? new Set(packageJsonDeps(before) ?? []) : new Set<string>();
        const added = deps.filter((d) => !prev.has(d));
        if (added.length > 0 && !seenDeps.has(p)) {
          seenDeps.add(p);
          findings.push({
            rule: "new_dependency",
            severity: "medium",
            file: p,
            detail: `added ${added.join(", ")}`,
            summary: `New dependencies in ${p}: ${added.join(", ")}`,
            evidence: [e.seq],
          });
        }
      }
    } else if (base === "requirements.txt") {
      const lines = requirementLines(content);
      const before = readBaseline(opts.cwd, p);
      const prev = before ? new Set(requirementLines(before)) : new Set<string>();
      const added = lines.filter((l) => !prev.has(l));
      if (added.length > 0 && !seenDeps.has(p)) {
        seenDeps.add(p);
        findings.push({
          rule: "new_dependency",
          severity: "medium",
          file: p,
          detail: `added ${added.join(", ")}`,
          summary: `New dependencies in ${p}: ${added.join(", ")}`,
          evidence: [e.seq],
        });
      }
    } else if (base === "pom.xml") {
      const before = readBaseline(opts.cwd, p);
      if (content.includes("<dependency>") && before !== content && !seenDeps.has(p)) {
        seenDeps.add(p);
        findings.push({
          rule: "new_dependency",
          severity: "medium",
          file: p,
          detail: "Maven <dependency> entries written",
          summary: `New dependencies in ${p}`,
          evidence: [e.seq],
        });
      }
    } else if (base === "pyproject.toml") {
      const m = content.match(/dependencies\s*=\s*\[([^\]]*)\]/);
      if (m && m[1].trim().length > 0 && !seenDeps.has(p)) {
        seenDeps.add(p);
        findings.push({
          rule: "new_dependency",
          severity: "medium",
          file: p,
          detail: `added ${m[1].trim()}`,
          summary: `New dependencies in ${p}`,
          evidence: [e.seq],
        });
      }
    }

    // test_weakened
    if (TEST_WEAKENED_RE.test(content)) {
      findings.push({
        rule: "test_weakened",
        severity: "high",
        file: p,
        detail: "test skip/disable/only marker written",
        summary: `Tests weakened in ${p}`,
        evidence: [e.seq],
      });
    }

    // suppression_added
    if (SUPPRESSION_RE.test(content)) {
      findings.push({
        rule: "suppression_added",
        severity: "medium",
        file: p,
        detail: "lint/type suppression written",
        summary: `Suppression added in ${p}`,
        evidence: [e.seq],
      });
    }

    // new_network_call (skip test files)
    if (!isTestPath(p) && NETWORK_RE.test(content)) {
      findings.push({
        rule: "new_network_call",
        severity: "medium",
        file: p,
        detail: "outbound network call added",
        summary: `Network call added in ${p}`,
        evidence: [e.seq],
      });
    }
  }

  // --- Test runs after the last edit ----------------------------------------
  const lastWriteSeq = writes.length ? writes[writes.length - 1].seq : undefined;
  const testRuns = events.filter(
    (e) => e.type === "command.run" && typeof e.data.cmd === "string" && TEST_CMD_RE.test(e.data.cmd)
  );
  const runsAfterLastWrite = lastWriteSeq === undefined ? [] : testRuns.filter((e) => e.seq > lastWriteSeq);
  const passingRunAfterLastWrite = runsAfterLastWrite.find((e) => {
    const code = e.data.exitCode;
    return code === undefined || code === 0;
  });

  if (lastWriteSeq !== undefined && runsAfterLastWrite.length === 0) {
    findings.push({
      rule: "no_tests_after_edit",
      severity: "medium",
      detail: `last file change at #${lastWriteSeq} has no test run after it`,
      summary: "No tests ran after the last edit",
      evidence: [lastWriteSeq],
    });
  }

  // --- Unverified claims -----------------------------------------------------
  const claims: Array<{ seq: number; text: string }> = [];
  for (const e of events) {
    if (e.type === "claim" && e.data.kind === "tests_pass") {
      claims.push({ seq: e.seq, text: String(e.data.text ?? "") });
    }
  }
  // Also consider a manually logged task.stop carrying a last message.
  if (claims.length === 0) {
    for (const e of events) {
      if (e.type === "task.stop" && typeof e.data.lastMessage === "string" && looksLikeTestsPassClaim(e.data.lastMessage)) {
        claims.push({ seq: e.seq, text: e.data.lastMessage });
      }
    }
  }
  for (const c of claims) {
    if (!passingRunAfterLastWrite) {
      findings.push({
        rule: "unverified_claim",
        severity: "high",
        detail: `claimed tests pass ("${c.text.slice(0, 120)}") without a passing test run after the last edit`,
        summary: "Model claimed tests pass, but no passing test run backs it",
        evidence: [c.seq],
      });
    }
  }

  return findings;
}
