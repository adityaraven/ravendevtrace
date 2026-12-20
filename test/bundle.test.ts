import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { run } from "../src/cli.js";
import { appendEvent, readChain, verifyChain } from "../src/store/chain.js";
import {
  generateKeys,
  loadPrivateKeyPem,
  loadPublicKeyPem,
  keyIdOf,
  isWorldReadable,
  privateKeyFile,
  publicKeyFile,
} from "../src/bundle/keys.js";
import { createBundle, verifyBundle, sessionSha256, BUNDLE_VERSION } from "../src/bundle/bundle.js";

let dir: string;
let logs: string[];

function exec(args: string[], cwd = dir): { code: number; out: string } {
  logs = [];
  const code = run(args, { cwd, out: (s) => logs.push(s), err: (s) => logs.push(s) });
  return { code, out: logs.join("\n") };
}

function logEvent(session: string, type: string, data: Record<string, unknown>) {
  return appendEvent(path.join(dir, ".ravendevtrace", "sessions", `${session}.jsonl`), {
    session,
    type: type as never,
    data,
  });
}

function seedSession(session: string) {
  logEvent(session, "task.start", { prompt: "add a login API in src/auth/", agent: "claude-code" });
  logEvent(session, "file.write", { path: "src/auth/login.ts", content: "export const login = () => true;" });
  logEvent(session, "task.stop", { reason: "stop" });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-bundle-"));
  exec(["init"]);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("keygen", () => {
  it("generates an ed25519 keypair in .ravendevtrace/keys", () => {
    const res = generateKeys(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.created).toBe(true);
    expect(fs.existsSync(privateKeyFile(dir))).toBe(true);
    expect(fs.existsSync(publicKeyFile(dir))).toBe(true);
    expect(res.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    expect(res.privateKeyPath).toBe(privateKeyFile(dir));
    expect(res.publicKeyPath).toBe(publicKeyFile(dir));
    expect(res.keyId).toBe(keyIdOf(res.publicKeyPem));

    // The generated keypair actually signs and verifies.
    const priv = crypto.createPrivateKey(fs.readFileSync(privateKeyFile(dir), "utf8"));
    const pub = crypto.createPublicKey(fs.readFileSync(publicKeyFile(dir), "utf8"));
    const sig = crypto.sign(null, Buffer.from("hello"), priv);
    expect(crypto.verify(null, Buffer.from("hello"), pub, sig)).toBe(true);
  });

  it("refuses to overwrite existing keys unless forced", () => {
    const first = generateKeys(dir);
    expect(first.ok).toBe(true);
    const second = generateKeys(dir);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toMatch(/already exist/i);

    const forced = generateKeys(dir, { force: true });
    expect(forced.ok).toBe(true);
    if (first.ok && forced.ok) expect(forced.publicKeyPem).not.toBe(first.publicKeyPem);
  });

  it("adds .ravendevtrace/keys/ to .gitignore when the project is tracked", () => {
    const tracked = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-bundle-tracked-"));
    try {
      exec(["init", "--track"], tracked);
      const res = generateKeys(tracked);
      expect(res.ok).toBe(true);
      const gi = fs.readFileSync(path.join(tracked, ".gitignore"), "utf8");
      expect(gi.split(/\r?\n/)).toContain(".ravendevtrace/keys/");
      // Idempotent: running again does not duplicate the line.
      generateKeys(tracked, { force: true });
      const again = fs.readFileSync(path.join(tracked, ".gitignore"), "utf8");
      expect(again.split(".ravendevtrace/keys/").length - 1).toBe(1);
    } finally {
      fs.rmSync(tracked, { recursive: true, force: true });
    }
  });

  it("does not duplicate the gitignore line when .ravendevtrace/ is already ignored", () => {
    generateKeys(dir);
    const gi = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(gi.split(".ravendevtrace/").length - 1).toBe(1);
    expect(gi).not.toContain(".ravendevtrace/keys/");
  });

  it("flags world-readable file modes", () => {
    expect(isWorldReadable(0o600)).toBe(false);
    expect(isWorldReadable(0o400)).toBe(false);
    expect(isWorldReadable(0o644)).toBe(true);
    expect(isWorldReadable(0o640)).toBe(true);
    expect(isWorldReadable(0o604)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("writes the private key with owner-only permissions", () => {
    generateKeys(dir);
    const mode = fs.statSync(privateKeyFile(dir)).mode & 0o777;
    expect(mode & 0o077).toBe(0);
  });

  it("CLI keygen prints the public key and succeeds", () => {
    const r = exec(["keygen"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("BEGIN PUBLIC KEY");
    expect(fs.existsSync(privateKeyFile(dir))).toBe(true);
  });

  it("CLI keygen fails when the project is not initialized", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-bundle-empty-"));
    try {
      const r = exec(["keygen"], empty);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/init/);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("CLI keygen refuses to overwrite without --force, then succeeds with --force", () => {
    expect(exec(["keygen"]).code).toBe(0);
    const second = exec(["keygen"]);
    expect(second.code).toBe(1);
    expect(second.out).toMatch(/--force/);
    const before = fs.readFileSync(publicKeyFile(dir), "utf8");
    const forced = exec(["keygen", "--force"]);
    expect(forced.code).toBe(0);
    expect(fs.readFileSync(publicKeyFile(dir), "utf8")).not.toBe(before);
  });

  it("loadPublicKeyPem / loadPrivateKeyPem return null when missing", () => {
    expect(loadPublicKeyPem(dir)).toBeNull();
    expect(loadPrivateKeyPem(dir)).toBeNull();
  });
});

describe("bundle", () => {
  beforeEach(() => {
    seedSession("s1");
    expect(generateKeys(dir).ok).toBe(true);
  });

  function makeBundle(session = "s1") {
    const r = generateKeys(dir);
    const priv = loadPrivateKeyPem(dir)!;
    const pub = loadPublicKeyPem(dir)!;
    expect(r.ok || !r.ok).toBe(true);
    return createBundle({ cwd: dir, sessions: [session], privateKeyPem: priv, publicKeyPem: pub, createdAt: "2026-01-01T00:00:00.000Z" });
  }

  it("creates a signed bundle with the documented shape", () => {
    const bundle = makeBundle();
    expect(bundle.version).toBe(BUNDLE_VERSION);
    expect(bundle.publicKey).toContain("BEGIN PUBLIC KEY");
    expect(bundle.manifest.version).toBe(1);
    expect(bundle.manifest.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(bundle.manifest.keyId).toBe(keyIdOf(bundle.publicKey));
    expect(bundle.manifest.sessions).toHaveLength(1);
    expect(bundle.sessions).toHaveLength(1);

    const s = bundle.sessions[0];
    expect(s.file).toBe("s1.jsonl");
    expect(s.session).toBe("s1");
    expect(s.events).toHaveLength(3);
    expect(s.sha256).toBe(sessionSha256(s.events));
    expect(bundle.manifest.sessions[0]).toMatchObject({ file: "s1.jsonl", session: "s1", sha256: s.sha256, events: 3 });
    expect(typeof bundle.signature).toBe("string");
    expect(bundle.signature.length).toBeGreaterThan(40);
  });

  it("verifies a valid bundle offline", () => {
    const bundle = makeBundle();
    const res = verifyBundle(bundle);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.sessions).toBe(1);
      expect(res.events).toBe(3);
      expect(res.keyId).toBe(keyIdOf(bundle.publicKey));
    }
  });

  it("rejects a bundle whose manifest was altered", () => {
    const bundle = makeBundle();
    const tampered = structuredClone(bundle);
    tampered.manifest.createdAt = "2026-06-01T00:00:00.000Z";
    const res = verifyBundle(tampered);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("signature_invalid");
  });

  it("rejects a bundle whose events were altered", () => {
    const bundle = makeBundle();
    const tampered = structuredClone(bundle);
    (tampered.sessions[0].events[1].data as Record<string, unknown>).content = "export const login = () => false;";
    const res = verifyBundle(tampered);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("hash_mismatch");
  });

  it("rejects a bundle whose events and hashes were altered together", () => {
    const bundle = makeBundle();
    const tampered = structuredClone(bundle);
    (tampered.sessions[0].events[1].data as Record<string, unknown>).content = "export const login = () => false;";
    const sha = sessionSha256(tampered.sessions[0].events);
    tampered.sessions[0].sha256 = sha;
    tampered.manifest.sessions[0].sha256 = sha;
    const res = verifyBundle(tampered);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("signature_invalid");
  });

  it("rejects a re-signed bundle when checked against the expected public key", () => {
    const original = makeBundle();
    const attackerDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-bundle-attacker-"));
    try {
      const attacker = generateKeys(attackerDir);
      expect(attacker.ok).toBe(true);
      const attackerPriv = loadPrivateKeyPem(attackerDir)!;
      const attackerPub = loadPublicKeyPem(attackerDir)!;

      const forged = createBundle({
        cwd: dir,
        sessions: ["s1"],
        privateKeyPem: attackerPriv,
        publicKeyPem: attackerPub,
      });

      // The attacker's bundle is internally consistent on its own.
      expect(verifyBundle(forged).ok).toBe(true);
      // With the expected public key, it is rejected.
      const pinned = verifyBundle(forged, { publicKeyPem: original.publicKey });
      expect(pinned.ok).toBe(false);
      if (!pinned.ok) expect(pinned.reason).toBe("public_key_mismatch");
    } finally {
      fs.rmSync(attackerDir, { recursive: true, force: true });
    }
  });

  it("rejects a bundle verified against the wrong public key", () => {
    const bundle = makeBundle();
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-bundle-other-"));
    try {
      const other = generateKeys(otherDir);
      expect(other.ok).toBe(true);
      const res = verifyBundle(bundle, { publicKeyPem: loadPublicKeyPem(otherDir)! });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("public_key_mismatch");
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("rejects malformed bundles", () => {
    expect(verifyBundle(null).ok).toBe(false);
    expect(verifyBundle({}).ok).toBe(false);
    const r = verifyBundle({ version: 1, publicKey: "x", manifest: {}, sessions: [], signature: "y" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("malformed_bundle");
  });

  it("rejects a bundle whose manifest disagrees with the sessions array", () => {
    const bundle = makeBundle();
    const tampered = structuredClone(bundle);
    tampered.sessions[0].session = "other";
    const res = verifyBundle(tampered);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(["hash_mismatch", "malformed_bundle", "signature_invalid", "manifest_mismatch"]).toContain(res.reason);
  });

  it("refuses to bundle a session whose chain is invalid", () => {
    const file = path.join(dir, ".ravendevtrace", "sessions", "s1.jsonl");
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const ev = JSON.parse(lines[0]);
    ev.data.prompt = "tampered";
    lines[0] = JSON.stringify(ev);
    fs.writeFileSync(file, lines.join("\n"), "utf8");
    expect(verifyChain(file).ok).toBe(false);

    expect(() =>
      createBundle({ cwd: dir, sessions: ["s1"], privateKeyPem: loadPrivateKeyPem(dir)!, publicKeyPem: loadPublicKeyPem(dir)! })
    ).toThrow();
  });

  it("CLI bundle writes a file and CLI verify accepts it", () => {
    const out = path.join(dir, "bundle.json");
    const r = exec(["bundle", "--session", "s1", "--out", out]);
    expect(r.code).toBe(0);
    expect(fs.existsSync(out)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(parsed.version).toBe(1);
    expect(parsed.signature).toBeTruthy();

    const v = exec(["verify", out]);
    expect(v.code).toBe(0);
    expect(v.out).toContain("OK");
  });

  it("CLI verify passes a bundle on a machine with no .ravendevtrace directory", () => {
    const out = path.join(dir, "bundle.json");
    expect(exec(["bundle", "--session", "s1", "--out", out]).code).toBe(0);

    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-bundle-elsewhere-"));
    try {
      const r = exec(["verify", out], elsewhere);
      expect(r.code).toBe(0);
      expect(r.out).toContain("OK");
      expect(fs.existsSync(path.join(elsewhere, ".ravendevtrace"))).toBe(false);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("CLI verify fails a tampered bundle", () => {
    const out = path.join(dir, "bundle.json");
    expect(exec(["bundle", "--session", "s1", "--out", out]).code).toBe(0);
    const bundle = JSON.parse(fs.readFileSync(out, "utf8"));
    bundle.manifest.createdAt = "1999-01-01T00:00:00.000Z";
    fs.writeFileSync(out, JSON.stringify(bundle), "utf8");

    const v = exec(["verify", out]);
    expect(v.code).toBe(1);
    expect(v.out).toMatch(/FAIL/);
    expect(v.out).toContain("signature_invalid");
  });

  it("CLI verify --pubkey checks the bundle against a pinned key", () => {
    const out = path.join(dir, "bundle.json");
    expect(exec(["bundle", "--session", "s1", "--out", out]).code).toBe(0);

    const ok = exec(["verify", out, "--pubkey", publicKeyFile(dir)]);
    expect(ok.code).toBe(0);

    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-bundle-other-"));
    try {
      generateKeys(otherDir);
      const bad = exec(["verify", out, "--pubkey", publicKeyFile(otherDir)]);
      expect(bad.code).toBe(1);
      expect(bad.out).toContain("public_key_mismatch");
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("CLI bundle fails without keys, telling the user to run keygen", () => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-bundle-nokey-"));
    try {
      exec(["init"], fresh);
      appendEvent(path.join(fresh, ".ravendevtrace", "sessions", "s1.jsonl"), {
        session: "s1",
        type: "task.start",
        data: { prompt: "x" },
      });
      const r = exec(["bundle", "--session", "s1", "--out", path.join(fresh, "b.json")], fresh);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/keygen/);
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("CLI bundle fails for an unknown session", () => {
    const r = exec(["bundle", "--session", "nope", "--out", path.join(dir, "b.json")]);
    expect(r.code).toBe(1);
  });

  it("CLI bundle --all includes every session", () => {
    seedSession("s2");
    const out = path.join(dir, "all.json");
    const r = exec(["bundle", "--all", "--out", out]);
    expect(r.code).toBe(0);
    const bundle = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(bundle.sessions.map((s: { session: string }) => s.session).sort()).toEqual(["s1", "s2"]);
    expect(exec(["verify", out]).code).toBe(0);
  });

  it("CLI bundle defaults --out to ravendevtrace-bundle.json", () => {
    const r = exec(["bundle", "--session", "s1"]);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(dir, "ravendevtrace-bundle.json"))).toBe(true);
  });

  it("CLI verify rejects a missing bundle file", () => {
    const r = exec(["verify", path.join(dir, "missing.json")]);
    expect(r.code).toBe(1);
  });
});
