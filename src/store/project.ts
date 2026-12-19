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

export function isInitialized(cwd: string): boolean {
  return fs.existsSync(path.join(ravendevtraceDir(cwd), "config.json"));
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
