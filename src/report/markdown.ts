import type { ReportModel } from "./model.js";

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/**
 * Markdown rendering for PR comments and terminals. No HTML, no external
 * references.
 */
export function renderMarkdown(m: ReportModel): string {
  const lines: string[] = [];
  lines.push(`# RavenDevTrace report — \`${m.session}\``);
  lines.push("");
  lines.push(
    `**Chain:** ${m.verified ? "OK" : `FAIL (line ${m.verify.ok ? "?" : m.verify.line}: ${m.verify.ok ? "" : m.verify.reason})`} · **Agent:** ${m.agent ?? "unknown"} · **Model:** ${m.model ?? "unknown"} · **Tests:** ${m.tests.status === "not_run" ? "not run" : m.tests.status}`
  );
  lines.push("");
  lines.push("## Task");
  lines.push("");
  lines.push("> " + (m.task || "(no prompt recorded)").replace(/\r?\n/g, "\n> "));
  lines.push("");
  lines.push("## Findings");
  lines.push("");
  if (m.findings.length === 0) {
    lines.push("No unexpected changes found.");
  } else {
    lines.push("| Severity | Rule | Finding | Evidence |");
    lines.push("|---|---|---|---|");
    for (const f of m.findings) {
      lines.push(
        `| ${f.severity.toUpperCase()} | \`${cell(f.rule)}\` | ${cell(f.summary)}${f.file ? ` (\`${cell(f.file)}\`)` : ""} | ${f.evidence.map((s) => `#${s}`).join(" ")} |`
      );
    }
  }
  lines.push("");
  lines.push("## Claims");
  lines.push("");
  if (m.claims.length === 0) {
    lines.push("No claims recorded.");
  } else {
    for (const c of m.claims) {
      const badge = c.status === "verified" ? "Verified" : "Claimed";
      const ev = c.status === "verified" ? ` (evidence: ${c.evidenceSeqs.map((s) => `#${s}`).join(" ")})` : " (no supporting evidence event)";
      lines.push(`- **${badge}** ${cell(c.text)}${ev}`);
    }
  }
  lines.push("");
  lines.push("## What changed");
  lines.push("");
  if (m.files.length === 0) {
    lines.push("No files were changed.");
  } else {
    lines.push("| File | Writes | Added | Removed |");
    lines.push("|---|---|---|---|");
    for (const f of m.files) {
      lines.push(`| \`${cell(f.path)}\` | ${f.writes} | +${f.additions} | -${f.deletions} |`);
    }
  }
  lines.push("");
  if (m.decisions.length > 0) {
    lines.push("## Decisions");
    lines.push("");
    for (const d of m.decisions) {
      lines.push(`- **${cell(d.status)}** ${cell(d.text)}${d.reason ? ` — ${cell(d.reason)}` : ""} (#${d.seq})`);
    }
    lines.push("");
  }
  if (m.approvals.length > 0) {
    lines.push("## Human approvals");
    lines.push("");
    for (const a of m.approvals) {
      lines.push(`- Approved by **${cell(a.by)}**${a.scope ? ` — ${cell(a.scope)}` : ""} (#${a.seq})`);
    }
    lines.push("");
  }
  lines.push("---");
  lines.push(`Session file SHA-256: \`${m.sha256}\``);
  lines.push("Generated locally by RavenDevTrace. This does not independently guarantee correctness.");
  lines.push("");
  return lines.join("\n");
}
