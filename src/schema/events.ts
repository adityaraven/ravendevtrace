export const EVENT_TYPES = [
  "task.start",
  "task.stop",
  "tool.pre",
  "tool.post",
  "file.read",
  "file.write",
  "file.delete",
  "command.run",
  "claim",
  "decision",
  "approval",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export function isEventType(t: string): t is EventType {
  return (EVENT_TYPES as readonly string[]).includes(t);
}

/** An event as supplied by a caller (before seq/ts/prev/hash). */
export interface EventInput {
  session: string;
  type: EventType;
  data: Record<string, unknown>;
  ts?: string;
}

/** A fully formed, chained event as stored on disk. */
export interface ChainedEvent {
  seq: number;
  ts: string;
  session: string;
  type: EventType;
  data: Record<string, unknown>;
  prev: string;
  hash: string;
}

/** Fields covered by the hash. */
export type HashedFields = Pick<ChainedEvent, "seq" | "ts" | "session" | "type" | "data">;
