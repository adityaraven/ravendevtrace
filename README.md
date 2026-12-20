# RavenDevTrace

**Your AI agent's work, with receipts.**

A local-first, tamper-evident audit trail for AI-assisted software development. RavenDevTrace records what an AI coding agent did—prompts, tool calls, file changes, commands, tests, and decisions—in an append-only, hash-chained log that can be verified offline. Secrets are redacted before anything touches disk.

> **Status: Phase 7 (v0.1 feature-complete, pre-publish).** The event store, core CLI, Claude Code and Gemini CLI hook adapters, session viewer, "Unexpected Changes" drift detector, evidence-linked report, SVG receipt card, MCP decision ledger, and signed bundles with CI policy checks are implemented. The package is ready for `npm publish`—see [ROADMAP.md](ROADMAP.md).

## What works today

- `ravendevtrace init [--agent claude-code|gemini-cli]` — creates `.ravendevtrace/`, adds it to `.gitignore`, and optionally installs agent hooks into `.claude/settings.json` or `.gemini/settings.json`
- `ravendevtrace hook <agent>` — reads a hook payload from stdin (`claude-code` or `gemini-cli`) and records normalized events (fail-open)
- `ravendevtrace pause` / `ravendevtrace resume` — stop or resume hook recording for the project
- `ravendevtrace log` — appends a typed, redacted, hash-chained event to a session log
- `ravendevtrace verify` — recomputes every hash and confirms the log has not been altered
- `ravendevtrace show [session]` — session timeline with chain status (defaults to the newest session)
- `ravendevtrace scope [session]` — the "Unexpected Changes" detector: compares what the task asked for against what actually changed
- `ravendevtrace report [session]` — self-contained offline HTML report (or `--format md` for PR comments) with Verified/Claimed badges linked to evidence
- `ravendevtrace receipt [session]` — compact standalone SVG summary card
- `ravendevtrace decision add --rejected|--selected <text> --reason <why> [--path <p>]` — record a decision in the project-wide ledger
- `ravendevtrace decision list [--query <text>] [--status selected|rejected] [--path <p>]` — search recorded decisions
- `ravendevtrace mcp` — MCP server over stdio exposing the decision ledger to any MCP-capable agent
- `ravendevtrace keygen [--force]` — generate an ed25519 signing keypair in `.ravendevtrace/keys/`
- `ravendevtrace bundle --session <id> | --all [--out file]` — write a signed, offline-verifiable bundle of sessions
- `ravendevtrace verify <bundle.json> [--pubkey key.pem]` — verify a signed bundle offline (signature, hashes, chains)
- `ravendevtrace verify --policy <policy.json> [--session <id>]` — enforce a CI policy over session(s); exits 1 on a high-severity violation

### Claude Code integration

```bash
ravendevtrace init --agent claude-code
```

This merges six hook entries into `.claude/settings.json` (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SessionEnd`) without touching any existing settings or hooks. After that, every Claude Code session in the project is captured automatically:

| Claude Code hook | Recorded events |
|---|---|
| `SessionStart` | *(no event)*—saves the model name and start source for the session |
| `UserPromptSubmit` | `task.start` (prompt, agent, session id, permission mode, model if known) |
| `PreToolUse` | `tool.pre` (tool name, path/command summary) |
| `PostToolUse` | `tool.post` (with `durationMs`), plus `file.write` (Write/Edit, with +/- line stats), `file.read` (Read), `command.run` (Bash, exit code) |
| `Stop` | `task.stop` (with the last assistant message); ignored while `stop_hook_active` is true. If the final message claims tests pass, a `claim` event is recorded before it. |
| `SessionEnd` | `task.stop` (with the end reason) |

The project root is resolved from `CLAUDE_PROJECT_DIR` first, then the payload's `cwd`, then the hook's working directory—so the log still lands in the right project if the agent changes directory or enters a worktree.

Tool events are only recorded while a task is active (a prompt has been submitted and no `Stop` has fired). Hooks always exit 0—if anything goes wrong, the error is appended to `.ravendevtrace/error.log` and the agent continues unaffected. While `.ravendevtrace/paused` exists (`ravendevtrace pause`), nothing is recorded.

Every session is stored as plain JSONL at `.ravendevtrace/sessions/<session>.jsonl`. Nothing leaves your machine. There is no telemetry and no network code.

### Gemini CLI integration

```bash
ravendevtrace init --agent gemini-cli
```

This merges six hook entries into `.gemini/settings.json` (`SessionStart`, `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent`, `SessionEnd`) without touching any existing settings or hooks. Gemini CLI records the same normalized event schema as Claude Code, tagged `agent: "gemini-cli"`:

| Gemini CLI hook | Recorded events |
|---|---|
| `SessionStart` | *(no event)*—saves the model name and start source for the session |
| `BeforeAgent` | `task.start` (prompt, agent, session id, cwd, model if known) |
| `BeforeTool` | `tool.pre` (tool name, path/command summary) |
| `AfterTool` | `tool.post`, plus `file.write` (`write_file`, `replace`), `file.read` (`read_file`), `command.run` (`run_shell_command`, exit code from the response) |
| `AfterAgent` | `task.stop` (with the final response as `lastMessage`); ignored while `stop_hook_active` is true. If the response claims tests pass, a `claim` event is recorded before it. |
| `SessionEnd` | `task.stop` (with the end reason) |

The project root is resolved from `GEMINI_PROJECT_DIR` first, then the payload's `cwd`, then the hook's working directory. Tool names captured: `read_file`, `write_file`, `replace`, `run_shell_command` (other tools are still recorded as `tool.pre`/`tool.post`). Project hooks in `.gemini/settings.json` are fingerprinted by Gemini CLI, so it may ask you to trust them once after install.

## Quick start

Requires Node.js 20 or later.

```bash
# From the repo root
npm install
npm run build
npm link            # optional: makes `ravendevtrace` available globally

# Or, once published: npm install -g ravendevtrace

ravendevtrace init
ravendevtrace log --session s1 --type task.start --data '{"prompt":"add a login API","agent":"claude-code"}'
ravendevtrace log --session s1 --type tool.post --data '{"tool":"Edit","path":"src/auth.ts","ok":true}'
ravendevtrace verify
```

Expected output:

```
Initialized .ravendevtrace/ (sessions stored locally, redacted before disk).
seq=1 hash=<12 hex> session=s1 type=task.start
seq=2 hash=<12 hex> session=s1 type=tool.post
OK   s1.jsonl (2 events)
```

Edit any byte of the log and `verify` exits `1`, naming the corrupted line:

```
FAIL s1.jsonl at line 1: hash_mismatch
```

Without `npm link`, run the same commands as `node dist/bin.js <command>`.

## Commands

```
ravendevtrace init [--track] [--agent claude-code|gemini-cli]
                                                 Create .ravendevtrace/, add it to .gitignore, optionally install agent hooks
ravendevtrace pause | resume                     Stop or resume hook recording for this project
ravendevtrace log --type <type> --data <json> [--session <id>]
                                                 Append a hash-chained event to a session
ravendevtrace verify [file]                      Verify hash chain(s); exit 1 on tampering
ravendevtrace hook <agent>                       Read a hook payload from stdin (claude-code | gemini-cli; fail-open)
ravendevtrace show [session] [--last] [--json]   Show a session timeline (defaults to the newest session)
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
ravendevtrace mcp                                Run the MCP decision-ledger server over stdio
ravendevtrace keygen [--force]                   Generate an ed25519 signing keypair in .ravendevtrace/keys/
ravendevtrace bundle (--session <id> | --all) [--out file]
                                                 Write a signed, tamper-evident bundle of sessions
ravendevtrace verify <bundle.json> [--pubkey public.pem]
                                                 Verify a signed bundle offline
ravendevtrace verify --policy <policy.json> [--session <id>]
                                                 Enforce a policy over sessions; exit 1 on a high violation
```

`--track` skips editing `.gitignore` if you want to commit the session logs. `verify` with no argument checks every session in the current project; `verify <file>` checks a single log from anywhere. `decision add` is idempotent: recording the same text with the same status twice returns the original event instead of appending a duplicate.

Exit codes: `0` success, `1` verification or project error, `2` invalid arguments (or, for `scope`, a high-severity finding).

### Unexpected Changes (`scope`)

`ravendevtrace scope` reads the session's recorded task prompt (or `--task`) and compares it with what the agent actually did. Every finding carries the event `seq` numbers that prove it.

| Rule | Severity | What it catches |
|---|---|---|
| `out_of_scope_path` | medium | a file was written that the task never mentioned (test files and paths matching a file or directory named in the prompt are allowed) |
| `new_dependency` | medium | dependencies added to `package.json`, `requirements.txt`, `pom.xml`, or `pyproject.toml` (compared with the file on disk as a baseline) |
| `sensitive_file_touched` | medium | CI config, Dockerfiles, auth/permission/secret/env files, or lockfiles changed |
| `test_weakened` | high | `.skip`/`.only`/`xit`/`@Disabled`/`@Ignore`/`pytest.mark.skip` written |
| `suppression_added` | medium | `@ts-ignore`, `eslint-disable`, `# type: ignore`, `# noqa`, `@SuppressWarnings`, … |
| `new_network_call` | medium | `fetch(`, `axios`, `requests.`, `HttpClient`, … added to non-test source |
| `no_tests_after_edit` | medium | files changed but no test command ran after the last edit |
| `unverified_claim` | high | the model said tests pass but no passing test run followed the last edit |

```bash
ravendevtrace show --last      # timeline of the most recent session
ravendevtrace scope --last     # findings; exits 2 if any high-severity finding exists
ravendevtrace report --last    # writes ravendevtrace-report-<session>.html
ravendevtrace receipt --last --svg receipt.svg
```

### Evidence-linked report (`report`) and receipt (`receipt`)

`ravendevtrace report` writes a single self-contained HTML file—inline CSS, no scripts, no external resources—that opens offline in any browser. It contains the task, the scope findings, the claims, what changed (files with +/- line counts), decisions, human approvals, and the full event timeline.

- **Verified vs Claimed.** Every statement the model made is badged: **Verified** when a passing test run after the last edit backs it (the badge links to the evidence events), **Claimed** when it is narration with no supporting event.
- **Evidence links.** Findings and claims link to `#ev-<seq>` anchors in the timeline so a reviewer can jump to the event that proves them.
- **Footer.** Session file SHA-256 and a plain statement: *This does not independently guarantee correctness.*
- `--format md` prints Markdown (or writes it with `--out`) for pasting into a PR comment.

`ravendevtrace receipt` renders a compact SVG card (agent, model, task, files, test status, findings, Verified/Claimed/Rejected pills) for PR comments and sharing.

### Decision ledger and MCP server (`decision`, `mcp`)

AI agents forget why the codebase looks the way it does. RavenDevTrace keeps a project-wide **decision ledger**—a hash-chained session named `decisions`—so an agent can ask "what was already rejected, and for which files?" before repeating a mistake, and record new decisions as it goes.

```bash
ravendevtrace decision add --rejected "Session-based auth" --reason "stateless API needs JWT" --path src/auth/
ravendevtrace decision add --selected "JWT with short-lived access tokens" --reason "stateless" --path src/auth/
ravendevtrace decision list --query auth --status rejected
```

`ravendevtrace mcp` starts a newline-delimited JSON-RPC 2.0 server on stdio (protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`) that any MCP-capable agent can connect to. It exposes four tools:

| Tool | What it does |
|---|---|
| `search_decisions` | Keyword search over decision text and reason, with optional `status` and `path` filters |
| `get_constraints` | Rejected approaches (and approved ones) relevant to a file or directory; pathless decisions are treated as project-wide |
| `record_decision` | Record a selected or rejected approach with a reason, written to the ledger |
| `list_recent_findings` | Recent "Unexpected Changes" findings across all sessions, optionally filtered by `since` |

Register it with Claude Code from the project root:

```bash
claude mcp add ravendevtrace -- ravendevtrace mcp
```

The server only reads and appends inside `.ravendevtrace/`; it makes no network calls and never prints the log to stderr.

### Signed bundles and CI policy (`keygen`, `bundle`, `verify`)

A **bundle** packages one or more sessions into a single JSON file signed with ed25519, so anyone can verify it offline—without access to your `.ravendevtrace/` directory or your private key.

```bash
ravendevtrace keygen                                   # creates .ravendevtrace/keys/{private,public}.pem
ravendevtrace bundle --session s1 --out bundle.json    # or --all for every session
ravendevtrace verify bundle.json                       # works from any directory
ravendevtrace verify bundle.json --pubkey public.pem   # pin the expected signer
```

The bundle holds `{ version, publicKey, manifest, sessions, signature }`. The signature is ed25519 over the canonical JSON of the manifest, which records each session's file name, event count, and SHA-256. `verify` checks the signature, that the manifest matches the bundled events, each session's SHA-256, and every session's hash chain. Editing a manifest field fails with `signature_invalid`; editing an event fails with `hash_mismatch`; a bundle re-signed by a different key fails `public_key_mismatch` when you pass `--pubkey`. The private key is written with owner-only permissions and `.ravendevtrace/keys/` is added to `.gitignore`.

**Policy checks** let CI enforce rules over recorded sessions. Policies are JSON (no YAML dependency):

```json
{
  "version": 1,
  "rules": [
    {
      "id": "auth-needs-human",
      "when": { "path_matches": ["src/auth/**", "**/auth/**"] },
      "require": { "human_approval": true, "tests_passed_after_last_edit": true },
      "severity": "high"
    },
    { "id": "no-new-deps", "forbid": { "rule": "new_dependency" }, "severity": "medium" },
    { "id": "no-weakened-tests", "forbid": { "rule": "test_weakened" } }
  ]
}
```

```bash
ravendevtrace verify --policy ai-policy.json                 # check every session
ravendevtrace verify --policy ai-policy.json --session s1    # or just one
```

- `forbid: { rule }` fails when the scope detector reported that rule; `when.path_matches` (optional) limits it to matching files. Glob syntax: `**` crosses directories, `*` and `?` do not.
- `require` demands `human_approval` (an `approval` event) and/or `tests_passed_after_last_edit` (a passing test run after the last file write). With `when.path_matches`, the rule only applies when a written file matches; without `when`, it applies to the whole session.
- Policy rules default to `high` severity. High violations print `FAIL` and exit `1`; `medium`/`low` violations print `WARN` and exit `0`.
- A session with a broken hash chain fails immediately.

Ready-to-copy files live in [`examples/`](examples): `ai-policy.json`, a composite GitHub Action (`action.yml`), and an example PR workflow (`verify.yml`).

### Event types

| Type | Meaning |
|---|---|
| `task.start` | The developer's request; starts a session |
| `task.stop` | Session ended |
| `tool.pre` / `tool.post` | Before and after an agent tool call |
| `file.read` / `file.write` / `file.delete` | File-level changes made during the session |
| `command.run` | A shell command and its exit code |
| `claim` | A statement the model made (e.g. "all tests pass") |
| `decision` | An approach selected or rejected, with a reason |
| `approval` | A human sign-off |

## How the log is protected

**Hash chain.** Each event stores `prev` (the previous event's hash) and `hash = sha256(prev + "\n" + canonicalJson(seq, ts, session, type, data))`. The first event chains from 64 zeros. Editing, inserting, reordering, or deleting a line breaks verification at that line. Canonical JSON (recursively sorted keys, no whitespace) keeps hashes independent of property order.

**Redaction before disk.** Sensitive values are replaced with `[REDACTED:<kind>]` before an event is hashed or written, so secrets never enter the log even in hashed form. Covered patterns include `sk-*` API keys, GitHub and Slack tokens, AWS access key IDs, `Bearer` tokens, PEM private key blocks, `password=`/`secret:` style assignments, credentials in connection URLs, and string values under secret-named keys (`token`, `password`, `apiKey`, …).

**Append-only.** No command rewrites an existing line.

## Development

```bash
npm test          # 307 tests: canonical JSON, hash chain, redaction, CLI, hooks (Claude Code + Gemini CLI), show, scope detector, report, receipt, ledger, MCP, bundles, policy
npm run build     # TypeScript (strict) → dist/
npm run dev -- --help
```

```
src/
  cli.ts                 command dispatch, flags, exit codes
  bin.ts                 executable entry point
  schema/events.ts       event types and guards
  store/canonical.ts     deterministic JSON for hashing
  store/chain.ts         hash chain, append, verify
  store/project.ts       .ravendevtrace/ layout, init, active session pointer, pause marker
  store/sessions.ts      session listing and resolution (newest / explicit / active)
  store/ledger.ts        project decision ledger: record, search, constraints, recent findings
  redact/secrets.ts      write-time secret redaction
  mcp/server.ts          JSON-RPC 2.0 MCP server over stdio (decision ledger tools)
  bundle/keys.ts         ed25519 keypair generation, key ids, key loading
  bundle/bundle.ts       signed bundle creation and offline verification
  policy/policy.ts       JSON policy validation, glob matching, rule evaluation
  adapters/claude-code.ts  Claude Code hook payload → events (fail-open)
  adapters/gemini-cli.ts   Gemini CLI hook payload → events (fail-open)
  adapters/install.ts      merges hook entries into .claude/ or .gemini/settings.json
  detectors/scope.ts     task scope extraction and the Unexpected Changes rules
  report/model.ts        report model: files, tests, claims/badges, decisions, approvals, findings
  report/html.ts         self-contained offline HTML renderer
  report/markdown.ts     Markdown renderer for PR comments
  report/receipt.ts      standalone SVG receipt card
test/                    Vitest suites mirroring src/
```

## Roadmap

See [ROADMAP.md](ROADMAP.md) for the full plan. The v0.1 loop is complete; next up is publishing to npm and sharing it. See [RELEASING.md](RELEASING.md) for the publish checklist.

## License

MIT—see [LICENSE](LICENSE).
