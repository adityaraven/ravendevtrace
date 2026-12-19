# RavenDevTrace

**Your AI agent's work, with receipts.**

A local-first, tamper-evident audit trail for AI-assisted software development. RavenDevTrace records what an AI coding agent did—prompts, tool calls, file changes, commands, tests, and decisions—in an append-only, hash-chained log that can be verified offline. Secrets are redacted before anything touches disk.

> **Status: Phase 1 (early foundation).** The event store and core CLI are implemented. Agent integrations (Claude Code hooks), the drift detector, reports, and the MCP decision ledger are planned—see [ROADMAP.md](ROADMAP.md).

## What works today

- `ravendevtrace init` — creates `.ravendevtrace/` in your project and adds it to `.gitignore`
- `ravendevtrace log` — appends a typed, redacted, hash-chained event to a session log
- `ravendevtrace verify` — recomputes every hash and confirms the log has not been altered

Every session is stored as plain JSONL at `.ravendevtrace/sessions/<session>.jsonl`. Nothing leaves your machine. There is no telemetry and no network code.

## Quick start

Requires Node.js 20 or later.

```bash
# From the repo root
npm install
npm run build
npm link            # optional: makes `ravendevtrace` available globally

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
ravendevtrace init [--track]                     Create .ravendevtrace/ and add it to .gitignore
ravendevtrace log --type <type> --data <json> [--session <id>]
                                                 Append a hash-chained event to a session
ravendevtrace verify [file]                      Verify hash chain(s); exit 1 on tampering
```

`--track` skips editing `.gitignore` if you want to commit the session logs. `verify` with no argument checks every session in the current project; `verify <file>` checks a single log from anywhere.

Exit codes: `0` success, `1` verification or project error, `2` invalid arguments.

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
npm test          # 38 tests: canonical JSON, hash chain, redaction, CLI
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
  store/project.ts       .ravendevtrace/ layout, init
  redact/secrets.ts      write-time secret redaction
test/                    Vitest suites mirroring src/
```

## Roadmap

See [ROADMAP.md](ROADMAP.md) for the full plan. Next up: a Claude Code hook adapter that captures sessions automatically.

## License

MIT—see [LICENSE](LICENSE).
