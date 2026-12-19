import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { canonicalJson } from "./canonical.js";
import { redactValue } from "../redact/secrets.js";
import { isEventType, type ChainedEvent, type EventInput, type HashedFields } from "../schema/events.js";

export const GENESIS = "0".repeat(64);

export function hashEvent(prev: string, ev: HashedFields): string {
  const material = prev + "\n" + canonicalJson(ev);
  return crypto.createHash("sha256").update(material, "utf8").digest("hex");
}

export type VerifyResult =
  | { ok: true; count: number }
  | { ok: false; line: number; reason: string; detail?: string };

/** Read all events from a session file. */
export function readChain(file: string): ChainedEvent[] {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, "utf8");
  return raw
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as ChainedEvent);
}

export interface AppendOptions {
  /** Override timestamp (tests). */
  ts?: string;
  /** Override session id (defaults to input.session). */
  session?: string;
}

/**
 * Append one event to the chain file. The file is append-only: existing lines
 * are never rewritten. Secrets are redacted before hashing and writing.
 */
export function appendEvent(file: string, input: EventInput): ChainedEvent {
  if (!isEventType(input.type)) {
    throw new Error(`unknown event type: ${String(input.type)}`);
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });

  const existing = readChain(file);
  const last = existing.length ? existing[existing.length - 1] : undefined;
  const seq = last ? last.seq + 1 : 1;
  const prev = last ? last.hash : GENESIS;

  const redactedData = redactValue(input.data ?? {});
  const ts = input.ts ?? new Date().toISOString();
  const session = input.session;

  const hashed: HashedFields = { seq, ts, session, type: input.type, data: redactedData };
  const hash = hashEvent(prev, hashed);

  const event: ChainedEvent = { seq, ts, session, type: input.type, data: redactedData, prev, hash };
  fs.appendFileSync(file, JSON.stringify(event) + "\n", "utf8");
  return event;
}

/** Recompute every hash and verify prev/seq linkage. */
export function verifyChain(file: string): VerifyResult {
  if (!fs.existsSync(file)) return { ok: true, count: 0 };
  const raw = fs.readFileSync(file, "utf8");
  const lines = raw.split("\n");
  let expectedSeq = 1;
  let expectedPrev = GENESIS;
  let count = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length === 0) continue;
    const lineNo = i + 1;

    let ev: ChainedEvent;
    try {
      ev = JSON.parse(line) as ChainedEvent;
    } catch {
      return { ok: false, line: lineNo, reason: "malformed_json" };
    }
    if (!ev || typeof ev !== "object" || typeof ev.hash !== "string" || typeof ev.prev !== "string") {
      return { ok: false, line: lineNo, reason: "malformed_event" };
    }
    if (ev.seq !== expectedSeq) {
      return { ok: false, line: lineNo, reason: "seq_mismatch", detail: `expected ${expectedSeq}, got ${ev.seq}` };
    }
    if (ev.prev !== expectedPrev) {
      return { ok: false, line: lineNo, reason: "prev_mismatch" };
    }
    const recomputed = hashEvent(ev.prev, { seq: ev.seq, ts: ev.ts, session: ev.session, type: ev.type, data: ev.data });
    if (recomputed !== ev.hash) {
      return { ok: false, line: lineNo, reason: "hash_mismatch" };
    }
    expectedPrev = ev.hash;
    expectedSeq += 1;
    count += 1;
  }
  return { ok: true, count };
}
