import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { canonicalJson } from "../store/canonical.js";
import { sessionFile } from "../store/project.js";
import { loadSessionEvents } from "../store/sessions.js";
import { verifyChain, verifyEvents } from "../store/chain.js";
import { keyIdOf } from "./keys.js";
import type { ChainedEvent } from "../schema/events.js";

export const BUNDLE_VERSION = 1;

export interface BundleSession {
  file: string;
  session: string;
  sha256: string;
  events: ChainedEvent[];
}

export interface BundleManifestSession {
  file: string;
  session: string;
  sha256: string;
  events: number;
}

export interface BundleManifest {
  version: number;
  createdAt: string;
  keyId: string;
  sessions: BundleManifestSession[];
}

export interface Bundle {
  version: number;
  publicKey: string;
  manifest: BundleManifest;
  sessions: BundleSession[];
  signature: string;
}

/** SHA-256 of the session's canonical line serialization (one JSON object per line). */
export function sessionSha256(events: ChainedEvent[]): string {
  const text = events.length ? events.map((e) => JSON.stringify(e)).join("\n") + "\n" : "";
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export interface CreateBundleOptions {
  cwd: string;
  sessions: string[];
  privateKeyPem: string;
  publicKeyPem: string;
  createdAt?: string;
}

/**
 * Build a signed bundle for the given sessions. Refuses to bundle a session
 * whose hash chain does not verify. The signature is ed25519 over the
 * canonical JSON of the manifest.
 */
export function createBundle(opts: CreateBundleOptions): Bundle {
  const privateKey = crypto.createPrivateKey(opts.privateKeyPem);
  const publicKeyPem = opts.publicKeyPem;
  crypto.createPublicKey(publicKeyPem); // validate early

  const sessions: BundleSession[] = [];
  const manifestSessions: BundleManifestSession[] = [];

  for (const session of opts.sessions) {
    const file = sessionFile(opts.cwd, session);
    if (!fs.existsSync(file)) throw new Error(`Session not found: ${session}`);
    const check = verifyChain(file);
    if (!check.ok) {
      throw new Error(`Session ${session} has an invalid chain (line ${check.line}: ${check.reason}); refusing to bundle`);
    }
    const events = loadSessionEvents(opts.cwd, session);
    const sha256 = sessionSha256(events);
    const name = path.basename(file);
    sessions.push({ file: name, session, sha256, events });
    manifestSessions.push({ file: name, session, sha256, events: events.length });
  }

  const manifest: BundleManifest = {
    version: BUNDLE_VERSION,
    createdAt: opts.createdAt ?? new Date().toISOString(),
    keyId: keyIdOf(publicKeyPem),
    sessions: manifestSessions,
  };
  const signature = crypto
    .sign(null, Buffer.from(canonicalJson(manifest), "utf8"), privateKey)
    .toString("base64");

  return { version: BUNDLE_VERSION, publicKey: publicKeyPem, manifest, sessions, signature };
}

export type BundleVerifyResult =
  | { ok: true; sessions: number; events: number; keyId: string }
  | { ok: false; reason: string; detail?: string };

function fail(reason: string, detail?: string): BundleVerifyResult {
  return detail ? { ok: false, reason, detail } : { ok: false, reason };
}

/**
 * Verify a bundle entirely offline: signature over the manifest, manifest ↔
 * sessions consistency, per-session SHA-256, and every session's hash chain.
 * When `publicKeyPem` is given, the bundle must have been signed by that key.
 */
export function verifyBundle(bundle: unknown, opts: { publicKeyPem?: string } = {}): BundleVerifyResult {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) return fail("malformed_bundle", "not an object");
  const b = bundle as Partial<Bundle>;
  if (b.version !== BUNDLE_VERSION) return fail("malformed_bundle", `unsupported version: ${String(b.version)}`);
  if (typeof b.publicKey !== "string" || typeof b.signature !== "string") {
    return fail("malformed_bundle", "missing publicKey or signature");
  }
  if (!b.manifest || typeof b.manifest !== "object" || Array.isArray(b.manifest) || !Array.isArray(b.sessions)) {
    return fail("malformed_bundle", "missing manifest or sessions");
  }
  const m = b.manifest as Partial<BundleManifest>;
  if (
    m.version !== BUNDLE_VERSION ||
    typeof m.createdAt !== "string" ||
    typeof m.keyId !== "string" ||
    !Array.isArray(m.sessions)
  ) {
    return fail("malformed_bundle", "invalid manifest");
  }
  for (const s of b.sessions) {
    if (
      !s ||
      typeof s !== "object" ||
      typeof s.file !== "string" ||
      typeof s.session !== "string" ||
      typeof s.sha256 !== "string" ||
      !Array.isArray(s.events)
    ) {
      return fail("malformed_bundle", "invalid session entry");
    }
  }

  let key: crypto.KeyObject;
  let keyId: string;
  try {
    key = crypto.createPublicKey(b.publicKey);
    keyId = keyIdOf(b.publicKey);
  } catch {
    return fail("malformed_bundle", "invalid public key");
  }
  if (keyId !== m.keyId) return fail("malformed_bundle", "keyId does not match public key");

  if (opts.publicKeyPem !== undefined) {
    let expectedId: string;
    try {
      expectedId = keyIdOf(opts.publicKeyPem);
    } catch {
      return fail("public_key_mismatch", "invalid expected public key");
    }
    if (expectedId !== keyId) return fail("public_key_mismatch", `bundle signed by ${keyId}, expected ${expectedId}`);
  }

  let signatureOk = false;
  try {
    signatureOk = crypto.verify(
      null,
      Buffer.from(canonicalJson(m), "utf8"),
      key,
      Buffer.from(b.signature, "base64")
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) return fail("signature_invalid");

  if (m.sessions.length !== b.sessions.length) return fail("manifest_mismatch", "session count differs");
  let totalEvents = 0;
  for (let i = 0; i < b.sessions.length; i++) {
    const s = b.sessions[i];
    const ms = m.sessions[i];
    if (!ms || ms.file !== s.file || ms.session !== s.session || ms.sha256 !== s.sha256 || ms.events !== s.events.length) {
      return fail("manifest_mismatch", `session ${s.session}`);
    }
    if (sessionSha256(s.events) !== s.sha256) return fail("hash_mismatch", `session ${s.session}`);
    const chain = verifyEvents(s.events);
    if (!chain.ok) {
      return fail("chain_invalid", `session ${s.session} line ${chain.line}: ${chain.reason}`);
    }
    totalEvents += s.events.length;
  }

  return { ok: true, sessions: b.sessions.length, events: totalEvents, keyId };
}
