import type { ReportModel } from "./model.js";

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function clip(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

/**
 * A compact, standalone SVG summary card for PR comments and sharing.
 * Fixed 720px wide; height adapts to the number of findings.
 */
export function renderReceiptSvg(m: ReportModel): string {
  const W = 720;
  const PAD = 28;
  const high = m.findings.filter((f) => f.severity === "high").length;
  const rejected = m.decisions.filter((d) => d.status === "rejected").length;
  const maxFindings = 4;
  const shown = m.findings.slice(0, maxFindings);
  const more = m.findings.length - shown.length;

  const taskLine = clip(m.task || "(no prompt recorded)", 92);
  const title = clip(`${m.agent ?? "agent"}${m.model ? " · " + m.model : ""}`, 60);
  const testsText = m.tests.status === "passed" ? "Tests: passed" : m.tests.status === "failed" ? "Tests: failed" : "Tests: not run";
  const testsColor = m.tests.status === "passed" ? "#3fb950" : m.tests.status === "failed" ? "#f85149" : "#d29922";

  const hasVerified = m.claims.some((c) => c.status === "verified");
  const hasClaimed = m.claims.some((c) => c.status === "claimed");

  const findingsTop = 170;
  const rowH = 22;
  const findingsBlockH = shown.length > 0 || m.findings.length === 0 ? 28 + Math.max(1, shown.length + (more > 0 ? 1 : 0)) * rowH : 0;
  const H = findingsTop + findingsBlockH + 150;

  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">`);
  parts.push(`<rect width="${W}" height="${H}" rx="14" fill="#0d1117"/>`);
  parts.push(`<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="13.5" fill="none" stroke="#30363d"/>`);

  // Header
  parts.push(`<text x="${PAD}" y="40" fill="#e6edf3" font-size="20" font-weight="700">RavenDevTrace</text>`);
  parts.push(`<text x="${PAD}" y="62" fill="#8b949e" font-size="12">Your AI agent&#39;s work, with receipts.</text>`);
  const chainLabel = m.verified ? "chain OK" : "chain FAIL";
  const chainColor = m.verified ? "#3fb950" : "#f85149";
  parts.push(`<rect x="${W - PAD - 92}" y="24" width="92" height="24" rx="12" fill="${chainColor}" fill-opacity="0.15" stroke="${chainColor}" stroke-opacity="0.5"/>`);
  parts.push(`<text x="${W - PAD - 46}" y="40" fill="${chainColor}" font-size="12" font-weight="700" text-anchor="middle">${chainLabel}</text>`);

  // Agent / model
  parts.push(`<text x="${PAD}" y="98" fill="#e6edf3" font-size="15" font-weight="600">${escapeXml(title)}</text>`);
  parts.push(`<text x="${PAD}" y="120" fill="#c9d1d9" font-size="13">${escapeXml(taskLine)}</text>`);

  // Stat row
  const filesLabel = `${m.files.length} file${m.files.length === 1 ? "" : "s"}`;
  parts.push(`<text x="${PAD}" y="148" fill="#c9d1d9" font-size="13">${escapeXml(filesLabel)}</text>`);
  parts.push(`<text x="${PAD + 90}" y="148" fill="${testsColor}" font-size="13" font-weight="600">${escapeXml(testsText)}</text>`);

  let bx = PAD + 230;
  const pill = (label: string, color: string) => {
    const w = 10 + label.length * 7.2 + 12;
    parts.push(`<rect x="${bx}" y="134" width="${w}" height="22" rx="11" fill="${color}" fill-opacity="0.15" stroke="${color}" stroke-opacity="0.5"/>`);
    parts.push(`<text x="${bx + w / 2}" y="149" fill="${color}" font-size="12" font-weight="700" text-anchor="middle">${escapeXml(label)}</text>`);
    bx += w + 8;
  };
  if (m.findings.length > 0) {
    pill(`${m.findings.length} finding${m.findings.length === 1 ? "" : "s"}`, high > 0 ? "#f85149" : "#d29922");
    if (high > 0) pill(`${high} high`, "#f85149");
  } else {
    pill("0 findings", "#3fb950");
  }
  if (hasVerified) pill("Verified", "#3fb950");
  if (hasClaimed) pill("Claimed", "#d29922");
  if (rejected > 0) pill(`${rejected} rejected`, "#d29922");

  // Findings list
  let y = findingsTop;
  parts.push(`<line x1="${PAD}" y1="${y - 12}" x2="${W - PAD}" y2="${y - 12}" stroke="#30363d"/>`);
  if (m.findings.length === 0) {
    parts.push(`<text x="${PAD}" y="${y + 8}" fill="#3fb950" font-size="13" font-weight="600">No unexpected changes found.</text>`);
  } else {
    for (const f of shown) {
      const color = f.severity === "high" ? "#f85149" : f.severity === "medium" ? "#d29922" : "#8b949e";
      parts.push(`<circle cx="${PAD + 4}" cy="${y}" r="3.5" fill="${color}"/>`);
      parts.push(`<text x="${PAD + 16}" y="${y + 4}" fill="#e6edf3" font-size="12.5">${escapeXml(clip(f.rule, 22))}</text>`);
      parts.push(`<text x="${PAD + 170}" y="${y + 4}" fill="#c9d1d9" font-size="12.5">${escapeXml(clip(f.summary, 74))}</text>`);
      y += rowH;
    }
    if (more > 0) {
      parts.push(`<text x="${PAD + 16}" y="${y + 4}" fill="#8b949e" font-size="12.5">+${more} more</text>`);
      y += rowH;
    }
  }

  // Footer
  parts.push(`<line x1="${PAD}" y1="${H - 42}" x2="${W - PAD}" y2="${H - 42}" stroke="#30363d"/>`);
  parts.push(`<text x="${PAD}" y="${H - 20}" fill="#8b949e" font-size="11">session ${escapeXml(clip(m.session, 30))} · sha256 ${escapeXml(m.sha256.slice(0, 16))}… · local · does not independently guarantee correctness</text>`);
  parts.push(`</svg>`);
  return parts.join("\n") + "\n";
}
