/**
 * Secret redaction applied at write time, before anything is hashed or
 * written to disk. Pure functions; never mutate their input.
 */
export const REDACTED = "REDACTED";

const SECRET_KEY_RE = /(token|secret|password|passwd|pwd|api[_-]?key|apikey|authorization|auth[_-]?key|private[_-]?key|credential)/i;

const PATTERNS: Array<{ kind: string; re: RegExp; keep?: number[] }> = [
  // PEM private key blocks (multiline)
  { kind: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  // GitHub tokens
  { kind: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { kind: "github_token", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  // OpenAI / Anthropic style keys
  { kind: "api_key", re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g },
  // AWS access key ids
  { kind: "aws_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  // Slack tokens
  { kind: "slack_token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  // Bearer tokens (header form)
  { kind: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  // Credentials embedded in URLs
  { kind: "url_credentials", re: /([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:)([^\s@/"]+)(@)/gi, keep: [1, 3] },
  // key=value / key: value secrets
  { kind: "secret", re: /\b((?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key)\s*[:=]\s*)(["']?)([^\s"'`,;]+)(\2)/gi, keep: [1, 2, 4] },
];

export function redactString(input: string): string {
  let out = input;
  for (const p of PATTERNS) {
    if (p.keep) {
      const keeps = p.keep;
      out = out.replace(p.re, (...args: any[]) => {
        // args: full match, groups..., offset, whole string
        const groups = args.slice(1, -2) as string[];
        let res = "";
        for (let i = 0; i < groups.length; i++) res += groups[i] ?? "";
        // Rebuild with only kept groups around a single placeholder.
        const parts: string[] = [];
        for (let i = 1; i <= groups.length; i++) {
          if (keeps.includes(i)) parts.push(groups[i - 1] ?? "");
        }
        // For url_credentials: prefix + placeholder + "@"; for key=value: key + quote + placeholder + quote
        if (p.kind === "url_credentials") return `${parts[0]}[${REDACTED}:${p.kind}]${parts[1]}`;
        return `${parts[0]}${parts[1] ?? ""}[${REDACTED}:${p.kind}]${parts[2] ?? ""}`;
      });
    } else {
      out = out.replace(p.re, `[${REDACTED}:${p.kind}]`);
    }
  }
  return out;
}

export function redactValue<T>(value: T): T {
  if (typeof value === "string") return redactString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactValue(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (SECRET_KEY_RE.test(k) && typeof v === "string" && v.length > 0) {
        out[k] = `[${REDACTED}:secret]`;
      } else {
        out[k] = redactValue(v);
      }
    }
    return out as T;
  }
  return value;
}
