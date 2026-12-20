# Releasing RavenDevTrace

The package is named `ravendevtrace` and the CLI binary is `ravendevtrace`. Only `dist/` is published (`package.json` → `files`).

**Published:** `ravendevtrace@0.1.0` is live on npm (`latest` tag, published 2026-12-20). The registry also keeps npm's automatic `0.0.0-stage` placeholder from the first staged publish; it is harmless and `latest` points to `0.1.0`. Verified with a clean `npm install ravendevtrace@0.1.0` and a 26-check smoke run.

## 1. Pre-flight (already green on `main`)

```bash
npm test            # 307 tests
npm run build       # TypeScript strict → dist/
node dist/bin.js --help
```

## 2. Check the tarball contents

```bash
npm pack --dry-run
```

Confirm it includes `dist/**`, `package.json`, `README.md`, `LICENSE` and nothing else (no `.ravendevtrace/`, no keys, no `node_modules`).

## 3. Publish

```bash
npm login                                   # first time only
npm publish --access public --dry-run       # final check
npm publish --access public --otp=123456    # 2FA accounts need a one-time password
```

`prepublishOnly` runs `npm run build && npm test` automatically before the tarball is created, so a publish with a failing test or a TypeScript error is blocked.

On npm 10.x with a 2FA-enabled account, `npm publish` lands in npm's **staged publishing** flow: the package appears immediately with a `0.0.0-stage` placeholder while the real version is validated and published (usually within a minute). No manual approve step was needed here. A granular access token must have **Bypass 2FA** enabled, and must not carry organization permissions unless an org is selected.

To publish a version bump:

```bash
npm version patch        # or minor / major; creates a git tag
git push --follow-tags
```

## 4. Verify the published package

```bash
npx --yes ravendevtrace@latest --help
npx --yes ravendevtrace@latest init
```

## 5. Distribution checklist

- [x] `npm publish` succeeded; `https://www.npmjs.com/package/ravendevtrace` resolves (v0.1.0, 2026-12-20)
- [ ] GitHub release for the version, with a short "30-second demo" GIF or the receipt card
- [ ] Show HN post ("Show HN: RavenDevTrace – audit trail for AI coding agents, with receipts")
- [ ] r/ClaudeAI, r/ClaudeCode, r/ChatGPTCoding
- [ ] PR to `awesome-mcp-servers` (the `ravendevtrace mcp` server)
- [ ] Claude Code community / Discord
- [ ] Lead every post with the "Unexpected Changes" finding screenshot, not the feature list

## Notes

- The core stays MIT. Signed bundles and policy checks are in the open-source CLI; a future team/hosted module would live separately (see `ROADMAP.md`).
- No telemetry, no network calls in the core. The only outbound requests in the repo are user-run `npm publish` and the example GitHub Action's `npx`.
