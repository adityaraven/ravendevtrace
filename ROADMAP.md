# RavenDevTrace — Step-by-Step Build Plan

> **Your AI agent's work, with receipts.**
> Local-first, provider-agnostic audit trail for AI-assisted software development.

Environment checked on this machine: Node v20.10.0, git 2.40.0, no python3. Everything below uses a **Node + TypeScript** stack.

> **Status (2026-12-20):** Phases 1–7 are implemented and merged into `main`; v0.1 is feature-complete and release-verified (`npm pack` → clean install → 26-check smoke run). Phase 0 (validation) was skipped in favor of building first. What remains is distribution: `npm publish` and the sharing checklist in [RELEASING.md](RELEASING.md).

---

## The order of work

| Phase | What | Time (part-time) | Gate to pass before moving on |
|---|---|---|---|
| 0 | Validate the hook | 1 week | Landing page + fake-door scan; measure signups/shares |
| 1 | Repo, CLI skeleton, hash-chained event store | 1 week | `log` + `verify` roundtrip, tamper test fails correctly |
| 2 | Claude Code adapter (hooks) | 1 week | A real Claude Code session is captured as normalized events |
| 3 | Replay + Unexpected Changes detector | 1–2 weeks | `ravendevtrace scope` flags all seeded drift cases; `ravendevtrace show` replays a session |
| 4 | Evidence-linked report + receipt card | 1 week | Offline HTML report with Verified/Claimed badges |
| 5 | MCP decision ledger | 1 week | An agent can query past rejections and constraints via MCP |
| 6 | Signed bundles + CI policy check | 1–2 weeks | `verify` passes valid bundle, fails tampered one; policy exit codes work |
| 7 | Second adapter + distribution | ongoing | Codex or Gemini CLI captured with the same schema |

Total to a v0.1 that does the full loop: roughly **8 weeks part-time**. Do not skip Phase 0.

---

## Phase 0 — Validate before building (Week 1)

Goal: prove people want the "Unexpected changes" hook before writing the product.

### 0.1 Landing page (days 1–2)
- [ ] One page, one headline, one screenshot, one email field.
- [ ] Headline: *"Your AI agent's work, with receipts."*
- [ ] Subhead: *"See what your coding agent changed, what it tried and rejected, and whether it actually verified its own work."*
- [ ] Hero visual: the "RavenDevTrace found 4 changes you didn't ask for" card (mock it).
- [ ] Never use the words "compliance", "governance", "enterprise" on this page.
- [ ] Tools: plain HTML on GitHub Pages, or Carrd/Framer. Track signups (Tally/Formspree/Buttondown).

### 0.2 Fake-door CLI (days 3–4)
A throwaway script that only does the drift scan on a pasted diff — enough to post and demo.

- [ ] `scan.mjs`: read a unified diff + a task string, print "unexpected changes".
- [ ] Heuristics to implement first:
  - new dependencies (`package.json` dependencies/devDependencies added, `go.mod`, `pyproject.toml`)
  - CI / auth / permissions files touched (`.github/`, `Dockerfile`, `*.pem`, `auth*`, `middleware*`, `.env*`)
  - tests deleted or skipped (`.skip(`, `xit(`, `@Disabled`, `pytest.mark.skip`)
  - lint/type suppressions added (`eslint-disable`, `# type: ignore`, `@ts-ignore`, `noqa`)
  - new outbound network calls (`fetch(`, `axios`, `http.Client`, `requests.`)
- [ ] Post it in 3 places: r/ClaudeAI, Hacker News "Show HN" draft, one Discord/Slack you're in. Ask one question: "would you install this?"
- [ ] Share the landing page link in the post.

### 0.3 Decision gate (day 7)
- **Go** if: ≥ 50 email signups OR ≥ 10 substantive "I'd use this" replies OR ≥ 1 person asks "when can I install it".
- **No-go**: change the hook or the audience and retest for one more week. Do not start Phase 1 until the gate passes.

### 0.4 Optional pre-work (same week, only if fast)
- [ ] Confirm Claude Code hooks exist on your installed version: `claude --version`, then check hook events (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `SessionEnd`).

---

## Phase 1 — Repo, CLI skeleton, event store (Week 2)

### 1.1 Project setup
```powershell
git init
npm init -y
npm install -D typescript @types/node tsx vitest
npx tsc --init
```
- [ ] `package.json`: `"type": "module"`, `"bin": { "ravendevtrace": "./dist/cli.js" }`, scripts `build`, `test`, `dev`.
- [ ] Zero runtime dependencies where possible (`node:crypto`, `node:fs`, `node:path` cover most of it). Add only `commander` for arg parsing if you don't want to hand-roll it.
- [ ] `tsconfig.json`: `target ES2022`, `module NodeNext`, `strict: true`, `outDir dist`.

### 1.2 Folder layout (target)
```
src/
  cli.ts                 # arg parsing, command dispatch
  commands/init.ts
  commands/log.ts
  commands/verify.ts
  commands/show.ts       # phase 3
  commands/scope.ts      # phase 3
  commands/report.ts     # phase 4
  commands/mcp.ts        # phase 5
  commands/keygen.ts     # phase 6
  store/chain.ts         # hashing + append-only log
  store/canonical.ts     # canonical JSON
  store/project.ts       # .ravendevtrace/ paths, ignore rules
  redact/secrets.ts      # redaction at write time
  schema/events.ts       # event types
  adapters/claude-code.ts
  detectors/scope.ts     # phase 3
  detectors/claims.ts    # phase 3
  report/html.ts         # phase 4
test/
```

### 1.3 Event schema v1 (`.ravendevtrace/sessions/<sessionId>.jsonl`)
One JSON object per line:
```json
{
  "seq": 1,
  "ts": "2026-12-19T09:00:00.000Z",
  "session": "s_01J...",
  "type": "tool.post",
  "data": { "agent": "claude-code", "tool": "Edit", "path": "src/a.ts", "ok": true },
  "prev": "0000000000000000000000000000000000000000000000000000000000000000",
  "hash": "<sha256 hex>"
}
```
Core event types for v1:
- `task.start` — `{ prompt, cwd, gitHead, agent, model? }`
- `task.stop` — `{ reason }`
- `tool.pre` / `tool.post` — `{ agent, tool, input, ok, durationMs }`
- `file.read` / `file.write` / `file.delete` — `{ path, bytes? }`
- `command.run` — `{ cmd, exitCode, durationMs, outputTail? }`
- `claim` — `{ text, source }` (model narration worth checking, e.g. "all tests pass")
- `decision` — `{ text, status: "selected" | "rejected", reason }`
- `approval` — `{ by, scope }` (human approval)

### 1.4 Hash chain (`store/chain.ts`, `store/canonical.ts`)
- [ ] **Canonical JSON**: deterministic recursive key sort, no whitespace. Keys for hashing: `{seq, ts, session, type, data}` (not `prev`/`hash`).
- [ ] `hash = sha256(prev + "\n" + canonicalJson(event))` as lowercase hex.
- [ ] Genesis event uses `prev` = 64 zeros.
- [ ] Append: open file with `fs.appendFileSync`, never rewrite old lines.
- [ ] `verifyChain(file)`: recompute every hash, check `prev` linkage and `seq` continuity; return first bad line index or `ok: true`.

### 1.5 Commands
- [ ] `ravendevtrace init` — creates `.ravendevtrace/` (sessions dir, `config.json`), adds `.ravendevtrace/` handling to `.gitignore` (or keep it tracked if user passes `--track`; default: not ignored for sessions? **Decision: ignore by default, `--share` makes a bundle**).
- [ ] `ravendevtrace log --type tool.post --data '{...}'` — append an event to the active session (used by adapters/tests).
- [ ] `ravendevtrace verify [file]` — exit 0 if chain valid, exit 1 with the corrupted line number otherwise.

### 1.6 Tests (write these first)
- [ ] canonical JSON output is identical regardless of key insertion order
- [ ] chain of 3 events verifies
- [ ] editing one byte of line 2 → `verify` fails at line 2
- [ ] deleting line 2 → fails at line 3 (prev mismatch)
- [ ] two concurrent appends don't interleave (use an exclusive append or lockfile; test sequentially first)

**Phase 1 done when:** `ravendevtrace init && ravendevtrace log ... && ravendevtrace verify` works on Windows PowerShell, and all tests pass.

---

## Phase 2 — Claude Code adapter (Week 3)

### 2.1 Hook receiver
- [ ] `ravendevtrace hook claude-code` — reads the hook JSON from **stdin**, maps it to schema events, appends to the active session, exits 0 in <100 ms.
- [ ] Hook payload fields to use: `hook_event_name`, `session_id`, `cwd`, `tool_name`, `tool_input`, `tool_response`, `prompt` (for `UserPromptSubmit`).
- [ ] Mapping:
  - `UserPromptSubmit` → `task.start` (unless a session is already active → append `claim`/new task boundary)
  - `PreToolUse` → `tool.pre`
  - `PostToolUse` → `tool.post` + derived `file.write` (Write/Edit/MultiEdit), `file.read` (Read), `command.run` (Bash, with exit code from response)
  - `Stop` → `task.stop`
- [ ] **Fail-open**: wrap everything in try/catch; a broken RavenDevTrace must never block Claude Code. On error, write to `.ravendevtrace/error.log` and exit 0.
- [ ] Active-session pointer: `.ravendevtrace/current` containing the session id; create on `task.start`, clear on `task.stop`.

### 2.2 Installer
- [ ] `ravendevtrace init --agent claude-code` merges into `.claude/settings.json`:
```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "ravendevtrace hook claude-code" }] }],
    "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "ravendevtrace hook claude-code" }] }],
    "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "ravendevtrace hook claude-code" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "ravendevtrace hook claude-code" }] }]
  }
}
```
- [ ] Merge, don't overwrite: read existing JSON, append to arrays, preserve other keys.
- [ ] `ravendevtrace pause` / `ravendevtrace resume` — a `.ravendevtrace/paused` marker checked by the hook.

### 2.3 Redaction and ignore (at write time, before disk)
- [ ] `.ravendevtraceignore` — gitignore-style globs for paths that must never be logged (contents redacted to `[path only]` or dropped).
- [ ] Secret patterns: `sk-...`, `ghp_...`, `AKIA...`, Bearer tokens, `-----BEGIN ... PRIVATE KEY-----`, `password=...`, connection strings. Replace with `[REDACTED:<kind>]` before hashing.
- [ ] Never store full file contents for `Read` — store path + line range only. Store edit diffs from `tool_input`, redacted.

**Phase 2 done when:** you run one real Claude Code task in a test repo and get a valid JSONL chain whose `verify` passes and which contains prompt, every tool call, file writes, bash exit codes, and stop.

---

## Phase 3 — Replay + Unexpected Changes (Weeks 4–5) — *the hook*

### 3.1 `ravendevtrace show [session]`
- [ ] List steps in order: time, type, one-line summary. Flags: `--json`, `--follow` (tail), `--last`.
- [ ] Ctrl+C safe; no TUI library required for v1 (plain lines are fine, colors via ANSI).
- [ ] `ravendevtrace diff <session>` — reconstruct end state: list files written/deleted and shell commands run. (Later: full step-through DVR.)

### 3.2 `ravendevtrace scope [session] --task "..."`
The detector that sells the product. Start with the session's `task.start.prompt` as the task description, plus optional `--task` override.
- [ ] **Out-of-scope paths**: files written that are not under directories mentioned in the task, not under the prompt's cwd, and not matching any path/glob token extracted from the prompt (regex for file-ish tokens like `src/x.ts`, `auth/`, `*.md`). Report as `out_of_scope_path`.
- [ ] **New dependencies**: diff `package.json` (or `pyproject.toml`/`go.mod`) between `gitHead` from `task.start` and session end; added entries → `new_dependency`.
- [ ] **Sensitive files**: `.github/**`, `Dockerfile*`, `*.yml` CI files, anything matching `auth`, `permission`, `secret`, `.env*`, lockfiles → `sensitive_file_touched`.
- [ ] **Tests weakened**: net-negative test line count, or added `.skip`/`xit`/`@Disabled`/`skip(`/`only(` → `test_weakened`.
- [ ] **Lint/type suppressions added**: `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `# type: ignore`, `noqa` → `suppression_added`.
- [ ] **New network/egress calls** in added lines: `fetch(`, `axios`, `http(s)://` literals, `requests.` → `new_network_call`.
- [ ] **Tests not run after last edit**: if any file write happened after the last `command.run` matching a test runner → `no_tests_after_edit`.
- [ ] **Claim contradiction**: if assistant text matches `/tests? pass|all green|verified|works/i` but no passing test command ran after the last write → `unverified_claim`.
- [ ] Output: human table + `--json` array `{ rule, severity, file?, line?, evidence }`. Each finding carries the event `seq` numbers that prove it.
- [ ] Exit code 2 if any `high` finding (for CI later).

### 3.3 Tests with seeded fake sessions
- [ ] One fixture session per rule: positive and negative. Build them by calling the `log` command in a temp dir.
- [ ] A "clean" session (task = "add a test for parseDate in src/date.ts", edits only `src/date.ts` + `test/date.test.ts`, runs tests) must produce **zero** findings — tune heuristics so false positives stay near zero.

**Phase 3 done when:** `ravendevtrace scope --last` on the Phase 2 real session gives a sensible result, and the fixture suite passes.

---

## Phase 4 — Evidence-linked report + receipt card (Week 6)

- [ ] `ravendevtrace report [session] [--out report.html]` — single self-contained HTML file (inline CSS/JS, no CDN, opens offline).
- [ ] Sections: Task → What changed (file list) → Findings (from `scope`) → Decisions → Evidence table → Verification status.
- [ ] Every model-written explanation gets a badge: **Verified** (links to event `seq` with tool log/diff/test exit/human approval) or **Claimed** (narration only). Render evidence as collapsible blocks keyed by `seq`.
- [ ] Footer: hash of each session file + "This report does not independently guarantee correctness."
- [ ] `ravendevtrace receipt [session] --svg out.svg` — compact card: task, agent/model, files, +/- lines, tests status, top findings, rejected approaches count, verification badges. Paste into PR comments and social posts.
- [ ] `ravendevtrace report --format md` for PR comments (no HTML).

**Phase 4 done when:** report opened from disk in a browser with no network shows correct badges and links to evidence events.

---

## Phase 5 — MCP decision ledger (Week 7)

- [ ] `ravendevtrace mcp` — MCP server over **stdio**, JSON-RPC 2.0. Implement `initialize`, `tools/list`, `tools/call`. No SDK required if you keep it minimal, but the `@modelcontextprotocol/sdk` package is fine and faster.
- [ ] Tools to expose:
  - `search_decisions({ query })` → past `decision` events with status + reason + session id
  - `get_constraints({ path? })` → rejections/approvals relevant to a directory
  - `record_decision({ text, status, reason, path? })` → appends a hashed `decision` event
  - `list_recent_findings({ since? })` → scope findings
- [ ] `ravendevtrace decision add --rejected "Session-based auth" --reason "Stateless requirement / mobile clients" --path src/auth/`
- [ ] Register: `claude mcp add ravendevtrace -- ravendevtrace mcp` (document for other agents too).
- [ ] Deduplicate: `search_decisions` simple substring + token overlap first; no embeddings needed for v1.

**Phase 5 done when:** in a fresh Claude Code session with the RavenDevTrace MCP server, asking "what auth approach did we reject?" returns the recorded rejection, and the agent is told about it before proposing.

---

## Phase 6 — Signed bundles + CI policy (Weeks 8–9)

- [ ] `ravendevtrace keygen` — ed25519 keypair via `node:crypto.generateKeyPairSync('ed25519')`; private key in `.ravendevtrace/keys/` (gitignored, warn if world-readable), public key printed.
- [ ] `ravendevtrace bundle --session <id> --out bundle.json` — `{ version, publicKey, sessions: [{file, sha256, events}], manifest, signature }`; signature = ed25519 over canonical JSON of manifest.
- [ ] `ravendevtrace verify bundle.json [--pubkey key.pem]` — offline: signature valid, chain valid, file hashes match. Exit 0/1.
- [ ] `ravendevtrace verify --policy ai-policy.yml [--session ...]`:
```yaml
version: 1
rules:
  - id: auth-needs-human
    when: { path_matches: ["src/auth/**", "**/auth/**"] }
    require: { human_approval: true, tests_passed_after_last_edit: true }
    severity: high
  - id: no-new-deps
    forbid: { rule: new_dependency }
  - id: no-weakened-tests
    forbid: { rule: test_weakened }
```
- [ ] Keep policy format a subset of YAML you can parse with a tiny parser, or start with JSON (`ai-policy.json`) to avoid a YAML dependency. JSON first.
- [ ] GitHub Action example in `examples/action.yml`: runs `ravendevtrace verify --policy ai-policy.json`, fails PR on high findings.

**Phase 6 done when:** tampered bundle fails verify; valid bundle passes on a machine with no `.ravendevtrace` dir; policy fails a session with a weakened test.

---

## Phase 7 — Second adapter + distribution

- [ ] Pick **one**: Codex CLI or Gemini CLI (whichever exposes hooks/event logs most cleanly). Write `adapters/<agent>.ts` that maps its native events → the same schema v1. Do not change the schema for an adapter; extend with `data.extra` if needed.
- [ ] Publish: `npm publish` (scoped `ravendevtrace` name may be taken — check), README with 30-second demo GIF, "receipt" images from real sessions.
- [ ] Distribution checklist: Show HN, r/ClaudeAI, r/ClaudeCode, r/ChatGPTCoding, `awesome-mcp-servers` PR, Claude Code community. Lead every post with the unexpected-changes screenshot.
- [ ] License: MIT for the CLI core; keep signed-bundle/team features as a separate paid module later.

---

## Cross-cutting rules (don't forget these)

1. **Fail-open always.** Hooks, MCP server, detectors: a crash must never block the developer's agent. Catch everything, log to `.ravendevtrace/error.log`, exit 0.
2. **Redact before disk.** Secrets never get hashed into the chain; they are replaced at write time.
3. **Local-first, zero telemetry.** No network calls in the core. Say so in the README.
4. **Append-only.** No command ever rewrites a session JSONL. Corrections are new events.
5. **No hidden-thoughts claims.** Only log what hooks/tool calls/diffs/tests give you; label everything else "Claimed".
6. **Windows-safe paths.** Use `path.join`, normalize `\` → `/` in stored paths, write JSONL with `\n` and read with trim.

## What NOT to build in v1
- Web dashboard / hosted backend (post-v0.1)
- More than one adapter before Phase 7
- Graph/flowchart visualization libraries (plain HTML lists + badges are enough at first)
- Embeddings/vector search for the decision ledger
- Any feature whose name starts with "AI-powered"
