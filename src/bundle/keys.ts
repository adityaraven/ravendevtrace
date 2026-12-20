import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ravendevtraceDir } from "../store/project.js";

/** `.ravendevtrace/keys/` — signing keys live here and are gitignored. */
export function keysDir(cwd: string): string {
  return path.join(ravendevtraceDir(cwd), "keys");
}

export function privateKeyFile(cwd: string): string {
  return path.join(keysDir(cwd), "private.pem");
}

export function publicKeyFile(cwd: string): string {
  return path.join(keysDir(cwd), "public.pem");
}

/** Short fingerprint of a PEM public key: `sha256:<16 hex of SPKI DER>`. */
export function keyIdOf(publicKeyPem: string): string {
  const key = crypto.createPublicKey(publicKeyPem);
  const der = key.export({ type: "spki", format: "der" });
  return "sha256:" + crypto.createHash("sha256").update(der).digest("hex").slice(0, 16);
}

/** True when group/other permission bits are set (mode & 0o077). */
export function isWorldReadable(mode: number): boolean {
  return (mode & 0o077) !== 0;
}

export type KeygenResult =
  | {
      ok: true;
      created: boolean;
      privateKeyPath: string;
      publicKeyPath: string;
      publicKeyPem: string;
      keyId: string;
    }
  | { ok: false; error: string };

/** Ensure `.ravendevtrace/keys/` is ignored even in `init --track` projects. */
function ensureKeysIgnored(cwd: string): void {
  const giPath = path.join(cwd, ".gitignore");
  const existing = fs.existsSync(giPath) ? fs.readFileSync(giPath, "utf8") : "";
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (lines.some((l) => l === ".ravendevtrace/" || l === ".ravendevtrace" || l === ".ravendevtrace/keys/" || l === ".ravendevtrace/keys")) {
    return;
  }
  const sep = existing.length && !existing.endsWith("\n") ? "\n" : "";
  fs.writeFileSync(giPath, existing + sep + ".ravendevtrace/keys/\n", "utf8");
}

/** Generate an ed25519 signing keypair under `.ravendevtrace/keys/`. */
export function generateKeys(cwd: string, opts: { force?: boolean } = {}): KeygenResult {
  const privPath = privateKeyFile(cwd);
  const pubPath = publicKeyFile(cwd);
  if ((fs.existsSync(privPath) || fs.existsSync(pubPath)) && !opts.force) {
    return { ok: false, error: `Signing keys already exist in ${keysDir(cwd)}. Use --force to replace them.` };
  }

  fs.mkdirSync(keysDir(cwd), { recursive: true });
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

  fs.writeFileSync(privPath, privateKeyPem, { encoding: "utf8", mode: 0o600 });
  fs.writeFileSync(pubPath, publicKeyPem, { encoding: "utf8", mode: 0o644 });
  try {
    fs.chmodSync(privPath, 0o600);
  } catch {
    /* best effort (e.g. filesystems without POSIX modes) */
  }
  ensureKeysIgnored(cwd);

  return {
    ok: true,
    created: true,
    privateKeyPath: privPath,
    publicKeyPath: pubPath,
    publicKeyPem,
    keyId: keyIdOf(publicKeyPem),
  };
}

export function loadPrivateKeyPem(cwd: string): string | null {
  const f = privateKeyFile(cwd);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null;
}

export function loadPublicKeyPem(cwd: string): string | null {
  const f = publicKeyFile(cwd);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null;
}
