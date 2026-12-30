/**
 * Strips likely secrets from text before it leaves the machine or is stored
 * (SPEC 9.6): private keys, provider tokens, credentials in URLs and headers,
 * and values under secret-looking keys. Patterns are specific on purpose: a
 * false positive changes what the owner meant, so plain long hex or base64
 * strings (hashes, ids) are left alone. Design: DECISIONS.md "Ask proposals,
 * redaction, and injection corpus (M2b-T03)".
 */

/** What replaces a secret. Matches the audit log's marker. */
export const SECRET_MARK = "[redacted]";

export interface RedactionResult {
  text: string;
  /** How many secrets were replaced. */
  count: number;
}

interface Rule {
  name: string;
  pattern: RegExp;
  /** Default: the whole match becomes the mark. */
  replace?: (match: string, ...groups: string[]) => string;
}

/** What the name of a secret holds, as a pattern. */
export const KEY_WORDS =
  "password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?key|credentials?";

const RULES: readonly Rule[] = [
  {
    name: "private-key",
    // Unterminated blocks are cut to the end of the text.
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  {
    name: "url-credentials",
    // The lookbehind starts it only where a run of such characters starts: linear time.
    pattern: /(?<![a-z0-9+.-])\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]+):([^\s@/]+)@/gi,
    replace: (_m, scheme, user) => `${scheme}${user}:${SECRET_MARK}@`,
  },
  {
    name: "auth-header",
    pattern:
      /\b((?:authorization|proxy-authorization)\s*[:=]\s*(?:bearer|basic|token|bot)\s+)[^\s"',;]{6,}/gi,
    replace: (_m, prefix) => `${prefix}${SECRET_MARK}`,
  },
  {
    name: "bearer",
    pattern: /\b(bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi,
    replace: (_m, prefix) => `${prefix}${SECRET_MARK}`,
  },
  { name: "aws-key-id", pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b/g },
  {
    name: "code-host-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/g,
  },
  { name: "gitlab-token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { name: "chat-token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { name: "chat-webhook", pattern: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g },
  { name: "payment-key", pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { name: "model-api-key", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  {
    name: "key-value",
    // password=..., "api_key": "...", DB_PASSWORD: ..., Password=...; in connection strings.
    pattern: new RegExp(
      // The lookbehind starts it only where a run of name characters starts: linear time.
      `(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:${KEY_WORDS})[A-Za-z0-9_.-]*["']?\\s*[:=]\\s*)(["']?)(?!\\[redacted\\])([^\\s"'\`,;]{6,})\\2`,
      "gi",
    ),
    replace: (_m, prefix, quote) => `${prefix}${quote}${SECRET_MARK}${quote}`,
  },
];

/** Replaces every likely secret in `text` with `[redacted]`. Idempotent. */
export function redactSecrets(text: string): RedactionResult {
  let out = text;
  let count = 0;
  for (const rule of RULES) {
    out = out.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      // Every rule's groups always take part in the match, so they are strings.
      const groups = rest.slice(0, -2) as string[];
      const next = rule.replace ? rule.replace(match, ...groups) : SECRET_MARK;
      if (next !== match) count++;
      return next;
    });
  }
  return { text: out, count };
}

/** Names of the rules, for tests and docs. */
export const SECRET_RULES: readonly string[] = RULES.map((r) => r.name);
