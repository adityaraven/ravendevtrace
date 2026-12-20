import fs from "node:fs";
import path from "node:path";
import { initProject, isInitialized, sessionFile, sessionsDir, setPaused } from "./store/project.js";
import { appendEvent, verifyChain } from "./store/chain.js";
import { EVENT_TYPES, isEventType } from "./schema/events.js";
import { installClaudeCodeHooks, installGeminiHooks } from "./adapters/install.js";
import { handleClaudeCodeHook } from "./adapters/claude-code.js";
import { handleGeminiHook } from "./adapters/gemini-cli.js";
import { listSessions, resolveSession, sessionExists, loadSessionEvents } from "./store/sessions.js";
import { analyzeScope, hasHighFinding } from "./detectors/scope.js";
import { buildReport } from "./report/model.js";
import { renderHtml } from "./report/html.js";
import { renderMarkdown } from "./report/markdown.js";
import { renderReceiptSvg } from "./report/receipt.js";
import { recordDecision, searchDecisions, DECISION_STATUSES, type DecisionStatus } from "./store/ledger.js";
import { runMcpStream, runMcpSync } from "./mcp/server.js";
import { loadPolicy, evaluatePolicy } from "./policy/policy.js";
import { generateKeys, loadPrivateKeyPem, loadPublicKeyPem } from "./bundle/keys.js";
import { createBundle, verifyBundle, type Bundle } from "./bundle/bundle.js";
import type { ChainedEvent } from "./schema/events.js";

export interface CliIO {
  cwd?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Hook payload JSON (defaults to reading process.stdin synchronously). */
  stdin?: string;
}

function readStdinSync(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

const HELP = `ravendevtrace — your AI agent's work, with receipts.

Usage:
  ravendevtrace init [--track] [--agent claude-code|gemini-cli]
                                              Create .ravendevtrace/, add it to .gitignore, optionally install agent hooks
  ravendevtrace pause | resume                Stop or resume hook recording for this project
  ravendevtrace log --type <type> --data <json> [--session <id>]
                                              Append a hash-chained event to a session
  ravendevtrace verify [file]                 Verify hash chain(s); exit 1 on tampering
  ravendevtrace hook <agent>                  Read a hook payload from stdin and record it (claude-code | gemini-cli)
  ravendevtrace show [session] [--last] [--json]
                                              Show a session timeline (defaults to the newest session)
  ravendevtrace scope [session] [--last] [--task <text>] [--json]
                                              Detect unexpected changes; exit 2 on a high finding
  ravendevtrace report [session] [--last] [--out file] [--format html|md]
                                              Evidence-linked report (offline HTML by default)
  ravendevtrace receipt [session] [--last] [--svg file]
                                              Compact SVG summary card (stdout if --svg omitted)
  ravendevtrace decision add (--rejected|--selected) <text> --reason <why> [--path <p>]
                                              Record a decision in the project ledger
  ravendevtrace decision list [--query <text>] [--status selected|rejected] [--path <p>] [--json]
                                              Search recorded decisions
  ravendevtrace mcp                           Run the MCP decision-ledger server over stdio
  ravendevtrace verify [file] --policy <policy.json> [--session <id>]
                                              Check sessions against a policy; exit 1 on a high violation
  ravendevtrace verify <bundle.json> [--pubkey <public.pem>]
                                              Verify a signed bundle offline; exit 1 on failure
  ravendevtrace keygen [--force]              Create an ed25519 signing key in .ravendevtrace/keys/
  ravendevtrace bundle (--session <id> | --all) [--out <file>]
                                              Write a signed, tamper-evident bundle of sessions

Event types:
  ${EVENT_TYPES.join(", ")}
`;

function parseFlags(args: string[]): { _: string[]; flags: Record<string, string | boolean> } {
  const out: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      out.push(a);
    }
  }
  return { _: out, flags };
}

function cmdInit(flags: Record<string, string | boolean>, cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  const res = initProject(cwd, { track: flags.track === true });
  out(res.created ? "Initialized .ravendevtrace/ (sessions stored locally, redacted before disk)." : ".ravendevtrace/ already initialized.");
  if (flags.agent !== undefined) {
    let r: { ok: boolean; message: string };
    if (flags.agent === "claude-code") r = installClaudeCodeHooks(cwd);
    else if (flags.agent === "gemini-cli") r = installGeminiHooks(cwd);
    else {
      err(`Unknown agent: ${String(flags.agent)}. Supported: claude-code, gemini-cli`);
      return 2;
    }
    if (!r.ok) {
      err(r.message);
      return 1;
    }
    out(r.message);
  }
  return 0;
}

function cmdPause(paused: boolean, cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  if (!setPaused(cwd, paused)) {
    err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
    return 1;
  }
  out(paused ? "Paused. Hooks will not record anything until `ravendevtrace resume`." : "Resumed. Hooks will record sessions again.");
  return 0;
}

function cmdLog(flags: Record<string, string | boolean>, cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  if (!isInitialized(cwd)) {
    err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
    return 1;
  }
  const type = flags.type;
  if (typeof type !== "string" || type.length === 0) {
    err("Missing --type <event-type>.");
    return 2;
  }
  if (!isEventType(type)) {
    err(`Unknown event type: ${type}. Valid: ${EVENT_TYPES.join(", ")}`);
    return 2;
  }
  const rawData = flags.data;
  let data: Record<string, unknown>;
  if (rawData === undefined) {
    data = {};
  } else if (typeof rawData !== "string") {
    err("--data must be a JSON string.");
    return 2;
  } else {
    try {
      const parsed = JSON.parse(rawData);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        err("--data must be a JSON object.");
        return 2;
      }
      data = parsed as Record<string, unknown>;
    } catch {
      err("--data is not valid JSON.");
      return 2;
    }
  }
  const session = typeof flags.session === "string" && flags.session.length ? flags.session : "default";
  const file = sessionFile(cwd, session);
  const ev = appendEvent(file, { session, type, data });
  out(`seq=${ev.seq} hash=${ev.hash.slice(0, 12)} session=${session} type=${type}`);
  return 0;
}

function cmdVerify(args: string[], cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  let files: string[];
  if (args.length > 0) {
    files = [path.resolve(cwd, args[0])];
    if (!fs.existsSync(files[0])) {
      err(`File not found: ${args[0]}`);
      return 1;
    }
  } else {
    if (!isInitialized(cwd)) {
      err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
      return 1;
    }
    const dir = sessionsDir(cwd);
    files = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().map((f) => path.join(dir, f))
      : [];
  }

  let failed = 0;
  if (files.length === 0) {
    out("OK (no sessions yet)");
    return 0;
  }
  for (const f of files) {
    const res = verifyChain(f);
    const name = path.basename(f);
    if (res.ok) {
      out(`OK   ${name} (${res.count} event${res.count === 1 ? "" : "s"})`);
    } else {
      failed++;
      err(`FAIL ${name} at line ${res.line}: ${res.reason}${res.detail ? ` (${res.detail})` : ""}`);
    }
  }
  return failed === 0 ? 0 : 1;
}

function tryReadBundle(file: string): Bundle | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "manifest" in parsed && "signature" in parsed) {
      return parsed as Bundle;
    }
  } catch {
    /* not a bundle */
  }
  return null;
}

function cmdVerifyDispatch(
  args: string[],
  flags: Record<string, string | boolean>,
  cwd: string,
  out: (s: string) => void,
  err: (s: string) => void
): number {
  if (flags.policy !== undefined) return cmdVerifyPolicy(flags, cwd, out, err);
  if (args.length > 0) {
    const file = path.resolve(cwd, args[0]);
    if (fs.existsSync(file)) {
      const bundle = tryReadBundle(file);
      if (bundle) return cmdVerifyBundle(args[0], bundle, cwd, flags, out, err);
    }
  }
  return cmdVerify(args, cwd, out, err);
}

function cmdVerifyBundle(
  label: string,
  bundle: Bundle,
  cwd: string,
  flags: Record<string, string | boolean>,
  out: (s: string) => void,
  err: (s: string) => void
): number {
  let publicKeyPem: string | undefined;
  if (flags.pubkey !== undefined) {
    if (typeof flags.pubkey !== "string") {
      err("--pubkey requires a file path.");
      return 2;
    }
    const keyFile = path.resolve(cwd, flags.pubkey);
    if (!fs.existsSync(keyFile)) {
      err(`Public key not found: ${flags.pubkey}`);
      return 1;
    }
    publicKeyPem = fs.readFileSync(keyFile, "utf8");
  }
  const res = verifyBundle(bundle, { publicKeyPem });
  if (res.ok) {
    out(`OK   ${label} (${res.sessions} session${res.sessions === 1 ? "" : "s"}, ${res.events} events, signed by ${res.keyId})`);
    return 0;
  }
  err(`FAIL ${label}: ${res.reason}${res.detail ? ` (${res.detail})` : ""}`);
  return 1;
}

function cmdVerifyPolicy(
  flags: Record<string, string | boolean>,
  cwd: string,
  out: (s: string) => void,
  err: (s: string) => void
): number {
  if (typeof flags.policy !== "string") {
    err("--policy requires a file path.");
    return 2;
  }
  const loaded = loadPolicy(path.resolve(cwd, flags.policy));
  if (!loaded.ok) {
    err(loaded.error);
    return 1;
  }
  if (!isInitialized(cwd)) {
    err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
    return 1;
  }

  let sessions: string[];
  if (typeof flags.session === "string") {
    if (!sessionExists(cwd, flags.session)) {
      err(`Session not found: ${flags.session}`);
      return 1;
    }
    sessions = [flags.session];
  } else {
    sessions = listSessions(cwd).map((s) => s.session);
  }
  if (sessions.length === 0) {
    out("OK (no sessions yet)");
    return 0;
  }

  let blocked = false;
  for (const session of sessions) {
    const chain = verifyChain(sessionFile(cwd, session));
    if (!chain.ok) {
      err(`FAIL ${session}: chain invalid at line ${chain.line}: ${chain.reason}`);
      blocked = true;
      continue;
    }
    const violations = evaluatePolicy(buildReport(cwd, session), loaded.policy);
    if (violations.length === 0) {
      out(`OK   ${session} (${chain.count} events, 0 policy violations)`);
      continue;
    }
    for (const v of violations) {
      const where = v.file ? ` ${v.file}` : "";
      const ev = v.evidence.length ? ` (${v.evidence.map((n) => `#${n}`).join(", ")})` : "";
      const line = `${session}: ${v.rule}${where}: ${v.message}${ev}`;
      if (v.severity === "high") {
        err(`FAIL ${line}`);
        blocked = true;
      } else {
        out(`WARN ${line}`);
      }
    }
  }
  return blocked ? 1 : 0;
}

function cmdKeygen(
  flags: Record<string, string | boolean>,
  cwd: string,
  out: (s: string) => void,
  err: (s: string) => void
): number {
  if (!isInitialized(cwd)) {
    err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
    return 1;
  }
  const res = generateKeys(cwd, { force: flags.force === true });
  if (!res.ok) {
    err(res.error);
    return 1;
  }
  out(`Created ed25519 signing key ${res.keyId}`);
  out(`  private: ${res.privateKeyPath} (keep this secret; gitignored)`);
  out(`  public:  ${res.publicKeyPath}`);
  out(res.publicKeyPem.trimEnd());
  return 0;
}

function cmdBundle(
  flags: Record<string, string | boolean>,
  cwd: string,
  out: (s: string) => void,
  err: (s: string) => void
): number {
  if (!isInitialized(cwd)) {
    err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
    return 1;
  }
  const privateKeyPem = loadPrivateKeyPem(cwd);
  const publicKeyPem = loadPublicKeyPem(cwd);
  if (!privateKeyPem || !publicKeyPem) {
    err("No signing keys found. Run `ravendevtrace keygen` first.");
    return 1;
  }

  let sessions: string[];
  if (flags.all === true) {
    sessions = listSessions(cwd).map((s) => s.session);
  } else if (typeof flags.session === "string") {
    sessions = [flags.session];
  } else {
    err("Specify --session <id> or --all.");
    return 2;
  }
  if (sessions.length === 0) {
    err("No sessions to bundle.");
    return 1;
  }

  const outFile = path.resolve(cwd, typeof flags.out === "string" ? flags.out : "ravendevtrace-bundle.json");
  let bundle: Bundle;
  try {
    bundle = createBundle({ cwd, sessions, privateKeyPem, publicKeyPem });
  } catch (e) {
    err(`ravendevtrace: ${(e as Error).message}`);
    return 1;
  }
  fs.writeFileSync(outFile, JSON.stringify(bundle, null, 2) + "\n", "utf8");
  out(`Wrote ${outFile} (${bundle.sessions.length} session${bundle.sessions.length === 1 ? "" : "s"}, signed by ${bundle.manifest.keyId})`);
  return 0;
}

function cmdHook(args: string[], cwd: string, io: CliIO, err: (s: string) => void): number {
  const agent = args[0];
  if (agent !== "claude-code" && agent !== "gemini-cli") {
    err(`Unknown agent: ${String(agent)}. Supported: claude-code, gemini-cli`);
    return 2;
  }
  const raw = io.stdin !== undefined ? io.stdin : readStdinSync();
  if (!raw || raw.trim().length === 0) return 0;
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return 0;
    payload = parsed as Record<string, unknown>;
  } catch {
    return 0; // fail-open: never break the agent on a bad payload
  }
  if (agent === "gemini-cli") handleGeminiHook(payload, cwd);
  else handleClaudeCodeHook(payload, cwd);
  return 0; // always fail-open
}

function summarizeEvent(e: ChainedEvent): string {
  const d = e.data;
  const p = typeof d.path === "string" ? d.path : "";
  switch (e.type) {
    case "task.start": {
      const bits = [String(d.prompt ?? "")];
      if (typeof d.agent === "string") bits.push(`[${d.agent}${typeof d.model === "string" ? ` · ${d.model}` : ""}]`);
      return bits.join(" ");
    }
    case "task.stop": {
      const reason = typeof d.reason === "string" ? d.reason : "stop";
      return typeof d.lastMessage === "string" ? `${reason} — ${String(d.lastMessage).slice(0, 140)}` : reason;
    }
    case "tool.pre":
    case "tool.post": {
      const bits: string[] = [String(d.tool ?? "tool")];
      if (p) bits.push(p);
      if (typeof d.cmd === "string") bits.push(`$ ${d.cmd}`);
      if (e.type === "tool.post") {
        if (d.ok === false) bits.push("FAILED");
        if (typeof d.durationMs === "number") bits.push(`${d.durationMs}ms`);
      }
      return bits.join(" ");
    }
    case "file.read":
      return p;
    case "file.write": {
      const bits = [p];
      if (typeof d.additions === "number" || typeof d.deletions === "number") {
        bits.push(`+${d.additions ?? 0}/-${d.deletions ?? 0}`);
      }
      if (d.edit === true) bits.push("(edit)");
      if (typeof d.bytes === "number") bits.push(`${d.bytes}B`);
      return bits.join(" ");
    }
    case "file.delete":
      return p;
    case "command.run": {
      const exit = typeof d.exitCode === "number" ? `exit ${d.exitCode}` : "exit ?";
      return `$ ${String(d.cmd ?? "")} (${exit})`;
    }
    case "claim":
      return String(d.text ?? "");
    case "decision": {
      const status = typeof d.status === "string" ? d.status : "";
      const text = String(d.text ?? "");
      const reason = typeof d.reason === "string" && d.reason ? ` — ${d.reason}` : "";
      return `${status} ${text}${reason}`.trim();
    }
    case "approval":
      return `by ${String(d.by ?? "unknown")}`;
    default:
      return "";
  }
}

function cmdShow(args: string[], flags: Record<string, string | boolean>, cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  if (!isInitialized(cwd)) {
    err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
    return 1;
  }
  const explicit = args[0];
  const session = resolveSession(cwd, explicit);
  if (!session) {
    err("No sessions recorded yet. Run an agent session with hooks installed, or `ravendevtrace log ...`.");
    return 1;
  }
  if (!sessionExists(cwd, session)) {
    err(`No such session: ${session}`);
    return 1;
  }

  const events = loadSessionEvents(cwd, session);
  const verified = verifyChain(sessionFile(cwd, session));

  if (flags.json === true) {
    out(JSON.stringify({ session, verified: verified.ok, verify: verified, events }, null, 2));
    return 0;
  }

  out(`Session: ${session}`);
  if (verified.ok) {
    out(`chain OK (${verified.count} event${verified.count === 1 ? "" : "s"})`);
  } else {
    out(`chain FAIL at line ${verified.line}: ${verified.reason}${verified.detail ? ` (${verified.detail})` : ""}`);
  }
  out("");
  for (const e of events) {
    const summary = summarizeEvent(e);
    out(`#${e.seq}  ${e.type.padEnd(11)}  ${summary}`);
  }
  return 0;
}

function cmdScope(args: string[], flags: Record<string, string | boolean>, cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  if (!isInitialized(cwd)) {
    err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
    return 1;
  }
  const explicit = args[0];
  const session = resolveSession(cwd, explicit);
  if (!session) {
    err("No sessions recorded yet.");
    return 1;
  }
  if (!sessionExists(cwd, session)) {
    err(`No such session: ${session}`);
    return 1;
  }

  const events = loadSessionEvents(cwd, session);
  const task = typeof flags.task === "string" ? flags.task : undefined;
  const findings = analyzeScope(events, { cwd, task });

  if (flags.json === true) {
    out(JSON.stringify(findings, null, 2));
  } else if (findings.length === 0) {
    out(`No unexpected changes found in session ${session}.`);
  } else {
    const high = findings.filter((f) => f.severity === "high").length;
    out(`Session ${session}: ${findings.length} finding${findings.length === 1 ? "" : "s"} (${high} high)`);
    out("");
    for (const f of findings) {
      const sev = f.severity.toUpperCase().padEnd(6);
      out(`${sev} ${f.rule.padEnd(22)} ${f.summary}`);
      out(`       evidence: ${f.evidence.map((s) => `#${s}`).join(", ")}`);
    }
  }
  return hasHighFinding(findings) ? 2 : 0;
}

/** Resolve the session argument for report/receipt; prints errors and returns null on failure. */
function pickSession(args: string[], cwd: string, err: (s: string) => void): string | null {
  if (!isInitialized(cwd)) {
    err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
    return null;
  }
  const session = resolveSession(cwd, args[0]);
  if (!session) {
    err("No sessions recorded yet.");
    return null;
  }
  if (!sessionExists(cwd, session)) {
    err(`No such session: ${session}`);
    return null;
  }
  return session;
}

function cmdReport(args: string[], flags: Record<string, string | boolean>, cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  const session = pickSession(args, cwd, err);
  if (!session) return 1;

  const format = typeof flags.format === "string" ? flags.format.toLowerCase() : "html";
  if (format !== "html" && format !== "md") {
    err(`Unknown format: ${format}. Valid: html, md`);
    return 2;
  }

  const model = buildReport(cwd, session);
  const content = format === "md" ? renderMarkdown(model) : renderHtml(model);

  if (typeof flags.out === "string" && flags.out.length > 0) {
    const outPath = path.resolve(cwd, flags.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, content, "utf8");
    out(`Wrote ${format} report to ${outPath}`);
  } else if (format === "md") {
    out(content);
  } else {
    const defaultPath = path.join(cwd, `ravendevtrace-report-${session.replace(/[^A-Za-z0-9._-]/g, "_")}.html`);
    fs.writeFileSync(defaultPath, content, "utf8");
    out(`Wrote html report to ${defaultPath}`);
  }
  return 0;
}

function cmdReceipt(args: string[], flags: Record<string, string | boolean>, cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  const session = pickSession(args, cwd, err);
  if (!session) return 1;

  const svg = renderReceiptSvg(buildReport(cwd, session));
  if (typeof flags.svg === "string" && flags.svg.length > 0) {
    const outPath = path.resolve(cwd, flags.svg);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, svg, "utf8");
    out(`Wrote receipt to ${outPath}`);
  } else {
    // print raw SVG as a single chunk (out() may add nothing; join with newlines isn't needed)
    out(svg.replace(/\n$/, ""));
  }
  return 0;
}

function cmdDecision(args: string[], flags: Record<string, string | boolean>, cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  const sub = args[0];
  if (sub === "add") {
    if (!isInitialized(cwd)) {
      err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
      return 1;
    }
    const rejected = typeof flags.rejected === "string" ? flags.rejected : undefined;
    const selected = typeof flags.selected === "string" ? flags.selected : undefined;
    if ((rejected === undefined) === (selected === undefined)) {
      err("Specify exactly one of --rejected <text> or --selected <text>.");
      return 2;
    }
    const status: DecisionStatus = rejected !== undefined ? "rejected" : "selected";
    const text = (rejected ?? selected ?? "").trim();
    if (!text) {
      err("Decision text must not be empty.");
      return 2;
    }
    const reason = typeof flags.reason === "string" ? flags.reason : "";
    const p = typeof flags.path === "string" ? flags.path : undefined;
    const res = recordDecision(cwd, { text, status, reason, path: p });
    if (!res.ok) {
      err(res.error);
      return 1;
    }
    out(res.duplicate ? `Already recorded (#${res.seq}): ${status} — ${text}` : `Recorded #${res.seq} (${status}): ${text}`);
    return 0;
  }

  if (sub === "list") {
    if (!isInitialized(cwd)) {
      err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
      return 1;
    }
    let status: DecisionStatus | undefined;
    if (flags.status !== undefined) {
      if (flags.status !== "selected" && flags.status !== "rejected") {
        err(`--status must be one of: ${DECISION_STATUSES.join(", ")}`);
        return 2;
      }
      status = flags.status;
    }
    const query = typeof flags.query === "string" ? flags.query : undefined;
    const pathFilter = typeof flags.path === "string" ? flags.path : undefined;
    const limit = typeof flags.limit === "string" ? Number(flags.limit) : undefined;
    const results = searchDecisions(cwd, { query, status, path: pathFilter, limit: limit && Number.isFinite(limit) ? limit : undefined });

    if (flags.json === true) {
      out(JSON.stringify(results, null, 2));
      return 0;
    }
    if (results.length === 0) {
      out("No decisions recorded.");
      return 0;
    }
    for (const d of results) {
      const reason = d.reason ? ` — ${d.reason}` : "";
      const pathNote = d.path ? ` [${d.path}]` : "";
      out(`${d.status.padEnd(8)} ${d.text}${reason}${pathNote}  (${d.session}#${d.seq})`);
    }
    return 0;
  }

  err(`Unknown decision subcommand: ${String(sub)}. Use: decision add | decision list`);
  return 2;
}

function cmdMcp(cwd: string, io: CliIO, out: (s: string) => void, err: (s: string) => void): number {
  if (!isInitialized(cwd)) {
    err("No .ravendevtrace project found here. Run `ravendevtrace init` first.");
    return 1;
  }
  if (io.stdin !== undefined) {
    for (const line of runMcpSync({ cwd }, io.stdin)) out(line);
    return 0;
  }
  // Real stdio mode: newline-delimited JSON-RPC on process.stdin/stdout.
  void runMcpStream({ cwd, stdin: process.stdin, stdout: process.stdout });
  return 0;
}

export function run(args: string[], io: CliIO = {}): number {
  const cwd = io.cwd ?? process.cwd();
  const out = io.out ?? ((s: string) => console.log(s));
  const err = io.err ?? ((s: string) => console.error(s));

  const { _: positional, flags } = parseFlags(args);
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help === true) {
    out(HELP);
    return 0;
  }

  try {
    switch (cmd) {
      case "init":
        return cmdInit(flags, cwd, out, err);
      case "pause":
        return cmdPause(true, cwd, out, err);
      case "resume":
        return cmdPause(false, cwd, out, err);
      case "log":
        return cmdLog(flags, cwd, out, err);
      case "verify":
        return cmdVerifyDispatch(positional.slice(1), flags, cwd, out, err);
      case "keygen":
        return cmdKeygen(flags, cwd, out, err);
      case "bundle":
        return cmdBundle(flags, cwd, out, err);
      case "hook":
        return cmdHook(positional.slice(1), cwd, io, err);
      case "show":
        return cmdShow(positional.slice(1), flags, cwd, out, err);
      case "scope":
        return cmdScope(positional.slice(1), flags, cwd, out, err);
      case "report":
        return cmdReport(positional.slice(1), flags, cwd, out, err);
      case "receipt":
        return cmdReceipt(positional.slice(1), flags, cwd, out, err);
      case "decision":
        return cmdDecision(positional.slice(1), flags, cwd, out, err);
      case "mcp":
        return cmdMcp(cwd, io, out, err);
      default:
        err(`Unknown command: ${cmd}\n`);
        out(HELP);
        return 2;
    }
  } catch (e) {
    err(`ravendevtrace: ${(e as Error).message}`);
    return 1;
  }
}
