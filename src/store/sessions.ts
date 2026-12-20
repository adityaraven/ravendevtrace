import fs from "node:fs";
import path from "node:path";
import { sessionsDir, sessionFile, readCurrentSession } from "./project.js";
import { readChain } from "./chain.js";
import type { ChainedEvent } from "../schema/events.js";

export interface SessionInfo {
  session: string;
  file: string;
  mtimeMs: number;
}

/** All sessions in the project, newest first (by file modification time). */
export function listSessions(cwd: string): SessionInfo[] {
  const dir = sessionsDir(cwd);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const file = path.join(dir, f);
      return { session: f.slice(0, -".jsonl".length), file, mtimeMs: fs.statSync(file).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.session.localeCompare(b.session));
}

/**
 * Resolve which session a command refers to.
 * - explicit id → that session (even if the file doesn't exist yet; callers check)
 * - `--last` or omitted → the active session pointer if set, else the newest file
 * Returns null when there is nothing to resolve to.
 */
export function resolveSession(cwd: string, explicit?: string): string | null {
  if (explicit && explicit.length > 0) return explicit;
  const current = readCurrentSession(cwd);
  if (current) return current;
  const list = listSessions(cwd);
  return list.length ? list[0].session : null;
}

export function sessionExists(cwd: string, session: string): boolean {
  return fs.existsSync(sessionFile(cwd, session));
}

export function loadSessionEvents(cwd: string, session: string): ChainedEvent[] {
  return readChain(sessionFile(cwd, session));
}
