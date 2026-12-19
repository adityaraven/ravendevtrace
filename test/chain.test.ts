import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  GENESIS,
  hashEvent,
  appendEvent,
  verifyChain,
  readChain,
} from "../src/store/chain.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ravendevtrace-chain-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function makeFile(): string {
  return path.join(dir, "s1.jsonl");
}

describe("hash chain", () => {
  it("genesis is 64 zeros", () => {
    expect(GENESIS).toBe("0".repeat(64));
  });

  it("hash is deterministic and depends on prev and content", () => {
    const ev = { seq: 1, ts: "2026-01-01T00:00:00.000Z", session: "s", type: "task.start", data: { a: 1, b: 2 } };
    const h1 = hashEvent(GENESIS, ev);
    const h2 = hashEvent(GENESIS, { ...ev, data: { b: 2, a: 1 } });
    const h3 = hashEvent(GENESIS, { ...ev, data: { a: 1, b: 3 } });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });

  it("appends 3 events and verifies", () => {
    const f = makeFile();
    appendEvent(f, { session: "s1", type: "task.start", data: { prompt: "hi" } });
    appendEvent(f, { session: "s1", type: "tool.post", data: { tool: "Read", ok: true } });
    appendEvent(f, { session: "s1", type: "task.stop", data: { reason: "done" } });

    const raw = fs.readFileSync(f, "utf8");
    expect(raw.split("\n").filter(Boolean).length).toBe(3);

    const events = readChain(f);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(events[0].prev).toBe(GENESIS);
    expect(events[1].prev).toBe(events[0].hash);
    expect(events[2].prev).toBe(events[1].hash);
    expect(verifyChain(f)).toEqual({ ok: true, count: 3 });
  });

  it("fails at the exact line when one byte is edited", () => {
    const f = makeFile();
    appendEvent(f, { session: "s1", type: "task.start", data: { prompt: "hi" } });
    appendEvent(f, { session: "s1", type: "tool.post", data: { tool: "Read", ok: true } });
    appendEvent(f, { session: "s1", type: "task.stop", data: { reason: "done" } });

    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines[1] = lines[1].replace('"Read"', '"Writ"');
    fs.writeFileSync(f, lines.join("\n"));

    const res = verifyChain(f);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.line).toBe(2);
      expect(res.reason).toBe("hash_mismatch");
    }
  });

  it("fails when a line is deleted", () => {
    const f = makeFile();
    appendEvent(f, { session: "s1", type: "task.start", data: { prompt: "x" } });
    appendEvent(f, { session: "s1", type: "tool.pre", data: { tool: "Edit" } });
    appendEvent(f, { session: "s1", type: "task.stop", data: { reason: "done" } });

    const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
    fs.writeFileSync(f, [lines[0], lines[2]].join("\n") + "\n");

    const res = verifyChain(f);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.line).toBe(2);
    }
  });

  it("fails on malformed JSON lines", () => {
    const f = makeFile();
    appendEvent(f, { session: "s1", type: "task.start", data: { prompt: "x" } });
    fs.appendFileSync(f, "{not json}\n");
    const res = verifyChain(f);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.line).toBe(2);
  });

  it("verifies an empty or missing file as ok with 0 events", () => {
    expect(verifyChain(path.join(dir, "missing.jsonl"))).toEqual({ ok: true, count: 0 });
    const f = makeFile();
    fs.writeFileSync(f, "");
    expect(verifyChain(f)).toEqual({ ok: true, count: 0 });
  });

  it("redacts secrets before writing to disk", () => {
    const f = makeFile();
    const ev = appendEvent(f, {
      session: "s1",
      type: "command.run",
      data: { cmd: "curl -H 'Authorization: Bearer abcdefghijklmnop1234567890' https://x" },
    });
    const raw = fs.readFileSync(f, "utf8");
    expect(raw).not.toContain("abcdefghijklmnop1234567890");
    expect(raw).toContain("[REDACTED:bearer]");
    expect(ev.data.cmd).not.toContain("abcdefghijklmnop1234567890");
    expect(verifyChain(f).ok).toBe(true);
  });

  it("supports concurrent-ish rapid appends without corrupting the chain", () => {
    const f = makeFile();
    for (let i = 0; i < 50; i++) {
      appendEvent(f, { session: "s1", type: "tool.post", data: { i } });
    }
    const res = verifyChain(f);
    expect(res).toEqual({ ok: true, count: 50 });
  });

  it("rejects invalid event types", () => {
    const f = makeFile();
    expect(() =>
      appendEvent(f, { session: "s1", type: "not.a.real.type" as any, data: {} })
    ).toThrow(/unknown event type/i);
    expect(fs.existsSync(f)).toBe(false);
  });
});
