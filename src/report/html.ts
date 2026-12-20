import type { ReportModel, FileSummary } from "./model.js";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function badge(status: "verified" | "claimed"): string {
  return status === "verified"
    ? `<span class="badge ok">Verified</span>`
    : `<span class="badge warn">Claimed</span>`;
}

function testLabel(m: ReportModel): string {
  if (m.tests.status === "passed") return "Passed";
  if (m.tests.status === "failed") return "Failed";
  return "Not run";
}

function testBadgeClass(m: ReportModel): string {
  if (m.tests.status === "passed") return "ok";
  if (m.tests.status === "failed") return "bad";
  return "warn";
}

function evLinks(seqs: number[]): string {
  if (seqs.length === 0) return `<span class="muted">no evidence</span>`;
  return seqs.map((s) => `<a href="#ev-${s}">#${s}</a>`).join(" ");
}

function renderFileRows(files: FileSummary[]): string {
  if (files.length === 0) return `<tr><td colspan="4" class="muted">No files were changed.</td></tr>`;
  return files
    .map(
      (f) =>
        `<tr><td><code>${escapeHtml(f.path)}</code></td><td>${f.writes}</td><td class="add">+${f.additions}</td><td class="del">-${f.deletions}</td><td>${evLinks(f.evidenceSeqs)}</td></tr>`
    )
    .join("\n");
}

function renderFindings(m: ReportModel): string {
  if (m.findings.length === 0) {
    return `<p class="clean">No unexpected changes found.</p>`;
  }
  const rows = m.findings
    .map(
      (f) =>
        `<tr><td><span class="sev ${escapeHtml(f.severity)}">${escapeHtml(f.severity.toUpperCase())}</span></td><td><code>${escapeHtml(f.rule)}</code></td><td>${escapeHtml(f.summary)}${f.file ? ` <span class="muted">(${escapeHtml(f.file)})</span>` : ""}</td><td>${evLinks(f.evidence)}</td></tr>`
    )
    .join("\n");
  return `<table><thead><tr><th>Severity</th><th>Rule</th><th>Finding</th><th>Evidence</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderClaims(m: ReportModel): string {
  if (m.claims.length === 0) return `<p class="muted">No claims recorded.</p>`;
  return m.claims
    .map((c) => {
      const note =
        c.status === "verified"
          ? `Backed by evidence ${evLinks(c.evidenceSeqs)}`
          : `Model narration only — no supporting evidence event`;
      return `<div class="claim"><div>${badge(c.status)} <span class="claim-text">${escapeHtml(c.text)}</span></div><div class="claim-note">${note} · <a href="#ev-${c.seq}">#${c.seq}</a></div></div>`;
    })
    .join("\n");
}

function renderDecisions(m: ReportModel): string {
  if (m.decisions.length === 0) return `<p class="muted">No decisions recorded.</p>`;
  return m.decisions
    .map(
      (d) =>
        `<div class="decision"><span class="status ${escapeHtml(d.status.toLowerCase())}">${escapeHtml(d.status)}</span> <strong>${escapeHtml(d.text)}</strong>${d.reason ? ` — ${escapeHtml(d.reason)}` : ""} <a href="#ev-${d.seq}">#${d.seq}</a></div>`
    )
    .join("\n");
}

function renderApprovals(m: ReportModel): string {
  if (m.approvals.length === 0) return `<p class="muted">No human approvals recorded.</p>`;
  return m.approvals
    .map(
      (a) =>
        `<div class="approval">Approved by <strong>${escapeHtml(a.by)}</strong>${a.scope ? ` — ${escapeHtml(a.scope)}` : ""} <a href="#ev-${a.seq}">#${a.seq}</a></div>`
    )
    .join("\n");
}

function renderTimeline(m: ReportModel): string {
  return m.events
    .map((e) => {
      const data = JSON.stringify(e.data);
      const short = data.length > 160 ? data.slice(0, 160) + "…" : data;
      return `<li id="ev-${e.seq}"><span class="seq">#${e.seq}</span> <span class="etype">${escapeHtml(e.type)}</span> <span class="muted">${escapeHtml(e.ts)}</span><div class="evdata"><code>${escapeHtml(short)}</code></div></li>`;
    })
    .join("\n");
}

const CSS = `
:root { color-scheme: light; --fg:#1a1d21; --muted:#6b7280; --bg:#ffffff; --panel:#f6f7f9; --line:#e5e7eb; --ok:#157347; --warn:#9a6700; --bad:#b42318; }
* { box-sizing: border-box; }
body { margin:0; padding:32px 16px; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color:var(--fg); background:var(--bg); }
main { max-width: 980px; margin: 0 auto; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 28px 0 8px; padding-bottom: 4px; border-bottom: 1px solid var(--line); }
.sub { color: var(--muted); margin-bottom: 16px; }
.meta { display:flex; flex-wrap:wrap; gap:8px 16px; margin: 12px 0 4px; }
.kv { background: var(--panel); padding: 6px 10px; border-radius: 6px; }
.kv b { font-weight: 600; }
.muted { color: var(--muted); }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; background: var(--panel); padding: 1px 5px; border-radius: 4px; }
pre.task { background: var(--panel); padding: 10px 12px; border-radius: 6px; white-space: pre-wrap; margin: 0; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .03em; }
.add { color: var(--ok); } .del { color: var(--bad); }
.badge { display:inline-block; font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 999px; border: 1px solid transparent; }
.badge.ok { background:#e6f4ea; color:var(--ok); border-color:#b7dfc2; }
.badge.warn { background:#fff4d6; color:var(--warn); border-color:#f0d58a; }
.badge.bad { background:#fde8e6; color:var(--bad); border-color:#f3b8b2; }
.sev { display:inline-block; font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 4px; }
.sev.high { background:#fde8e6; color:var(--bad); }
.sev.medium { background:#fff4d6; color:var(--warn); }
.sev.low { background:var(--panel); color:var(--muted); }
.clean { color: var(--ok); font-weight: 600; }
.claim, .decision, .approval { padding: 6px 0; border-bottom: 1px solid var(--line); }
.claim-note { color: var(--muted); font-size: 12.5px; margin-top: 2px; }
.status { display:inline-block; font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 4px; background: var(--panel); text-transform: uppercase; }
.status.rejected { background:#fde8e6; color:var(--bad); }
.status.selected { background:#e6f4ea; color:var(--ok); }
ol.events { padding-left: 0; list-style: none; }
ol.events li { padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; margin-bottom: 6px; }
ol.events li:target { border-color: #2f6feb; box-shadow: 0 0 0 2px #cfe0ff; }
.seq { font-weight: 700; }
.etype { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; }
.evdata { margin-top: 4px; word-break: break-word; }
.evdata code { background: transparent; padding: 0; }
footer { margin-top: 32px; padding-top: 12px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; }
footer code { word-break: break-all; }
@media print { body { padding: 0; } }
`;

/**
 * Render a single self-contained HTML document (inline CSS, no scripts, no
 * external resources) that opens offline.
 */
export function renderHtml(m: ReportModel): string {
  const title = `RavenDevTrace report — ${m.session}`;
  const chain =
    m.verified
      ? `<span class="badge ok">chain OK</span> <span class="muted">${m.events.length} event${m.events.length === 1 ? "" : "s"}</span>`
      : `<span class="badge bad">chain FAIL</span> <span class="muted">line ${m.verify.ok ? "" : m.verify.line}: ${escapeHtml(m.verify.ok ? "" : m.verify.reason)}${!m.verify.ok && m.verify.detail ? ` (${escapeHtml(m.verify.detail)})` : ""}</span>`;

  const high = m.findings.filter((f) => f.severity === "high").length;
  const findingsHead =
    m.findings.length === 0
      ? ""
      : `<span class="muted">${m.findings.length} finding${m.findings.length === 1 ? "" : "s"}, ${high} high</span>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<h1>RavenDevTrace Report</h1>
<div class="sub">Session <code>${escapeHtml(m.session)}</code> · ${chain}</div>

<div class="meta">
  <div class="kv"><b>Agent:</b> ${escapeHtml(m.agent ?? "unknown")}</div>
  <div class="kv"><b>Model:</b> ${escapeHtml(m.model ?? "unknown")}</div>
  <div class="kv"><b>Tests:</b> <span class="badge ${testBadgeClass(m)}">${escapeHtml(testLabel(m))}</span>${m.tests.command ? ` <code>${escapeHtml(m.tests.command)}</code>` : ""}</div>
  <div class="kv"><b>Files changed:</b> ${m.files.length}</div>
</div>

<h2>Task</h2>
<pre class="task">${escapeHtml(m.task || "(no prompt recorded)")}</pre>

<h2>Unexpected changes ${findingsHead}</h2>
${renderFindings(m)}

<h2>Claims</h2>
${renderClaims(m)}

<h2>What changed</h2>
<table>
<thead><tr><th>File</th><th>Writes</th><th>Added</th><th>Removed</th><th>Evidence</th></tr></thead>
<tbody>
${renderFileRows(m.files)}
</tbody>
</table>

<h2>Decisions</h2>
${renderDecisions(m)}

<h2>Human approvals</h2>
${renderApprovals(m)}

<h2>Timeline</h2>
<ol class="events">
${renderTimeline(m)}
</ol>

<footer>
<p>Session file SHA-256: <code>${escapeHtml(m.sha256)}</code></p>
<p>Generated locally by RavenDevTrace. This report reflects the recorded events only. This does not independently guarantee correctness.</p>
</footer>
</main>
</body>
</html>
`;
}
