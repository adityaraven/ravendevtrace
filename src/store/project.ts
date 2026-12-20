import fs from "node:fs";
import path from "node:path";

export const RAVENDEVTRACE_DIR = ".ravendevtrace";

export function ravendevtraceDir(cwd: string): string {
  return path.join(cwd, RAVENDEVTRACE_DIR);
}

export function sessionsDir(cwd: string): string {
  return path.join(ravendevtraceDir(cwd), "sessions");
}

export function sessionFile(cwd: string, session: string): string {
  // Guard against path traversal in session names.
  const safe = session.replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(sessionsDir(cwd), `${safe}.jsonl`);
}

/** Per-session metadata (e.g. the model reported by SessionStart). */
export function metaFile(cwd: string, session: string): string {
  const safe = session.replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(ravendevtraceDir(cwd), "meta", `${safe}.json`);
}

export function isInitialized(cwd: string): boolean {
  return fs.existsSync(path.join(ravendevtraceDir(cwd), "config.json"));
}

/** Active-session pointer: `.ravendevtrace/current` holds the current session id. */
export function currentFile(cwd: string): string {
  return path.join(ravendevtraceDir(cwd), "current");
}

export function readCurrentSession(cwd: string): string | null {
  const f = currentFile(cwd);
  if (!fs.existsSync(f)) return null;
  const s = fs.readFileSync(f, "utf8").trim();
  return s.length ? s : null;
}

export function writeCurrentSession(cwd: string, session: string): void {
  fs.mkdirSync(ravendevtraceDir(cwd), { recursive: true });
  fs.writeFileSync(currentFile(cwd), session + "\n", "utf8");
}

export function clearCurrentSession(cwd: string): void {
  fs.rmSync(currentFile(cwd), { force: true });
}

/** Pause marker: `.ravendevtrace/paused`. While present, hooks record nothing. */
export function pauseFile(cwd: string): string {
  return path.join(ravendevtraceDir(cwd), "paused");
}

export function isPaused(cwd: string): boolean {
  return fs.existsSync(pauseFile(cwd));
}

/** Returns false when the project is not initialized. */
export function setPaused(cwd: string, paused: boolean): boolean {
  if (!isInitialized(cwd)) return false;
  if (paused) {
    fs.writeFileSync(pauseFile(cwd), new Date().toISOString() + "\n", "utf8");
  } else {
    fs.rmSync(pauseFile(cwd), { force: true });
  }
  return true;
}

export function initProject(cwd: string, opts: { track?: boolean } = {}): { created: boolean } {
  const dir = ravendevtraceDir(cwd);
  const configPath = path.join(dir, "config.json");
  const created = !fs.existsSync(configPath);

  fs.mkdirSync(sessionsDir(cwd), { recursive: true });
  if (created) {
    fs.writeFileSync(
      configPath,
      JSON.stringify({ version: 1, createdAt: new Date().toISOString() }, null, 2) + "\n",
      "utf8"
    );
  }

  if (!opts.track) {
    const giPath = path.join(cwd, ".gitignore");
    const existing = fs.existsSync(giPath) ? fs.readFileSync(giPath, "utf8") : "";
    const hasEntry = existing.split(/\r?\n/).some((l) => l.trim() === ".ravendevtrace/");
    if (!hasEntry) {
      const sep = existing.length && !existing.endsWith("\n") ? "\n" : "";
      fs.writeFileSync(giPath, existing + sep + ".ravendevtrace/\n", "utf8");
    }
  }
  return { created };
}
