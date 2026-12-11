/**
 * Deterministic, composable, multi-layer redaction pipeline shared by the diagnosis
 * pipeline, the evidence-ingestion path and the embedding pipeline, so no stored row
 * and no outbound LLM request ever carries obvious credentials.
 *
 * Every layer replaces matches with a fixed placeholder and only ever records a
 * per-category COUNT in the structured {@link RedactionSummary} — raw matched values
 * are never logged, stored or returned.
 *
 * This is first-line defense, not a complete secret scanner (see docs/SECURITY.md
 * release blockers): it covers well-known token shapes and is regex-based by design.
 */

export type RedactionCategory =
  | "private_key"
  | "authorization_header"
  | "cookie_header"
  | "connection_url_credentials"
  | "jwt"
  | "aws_access_key"
  | "github_token"
  | "slack_token"
  | "stripe_key"
  | "api_key"
  | "secret_assignment"
  | "email"
  | "ip_address";

export const REDACTION_CATEGORIES: readonly RedactionCategory[] = [
  "private_key",
  "authorization_header",
  "cookie_header",
  "connection_url_credentials",
  "jwt",
  "aws_access_key",
  "github_token",
  "slack_token",
  "stripe_key",
  "api_key",
  "secret_assignment",
  "email",
  "ip_address",
];

/** Per-category match counts plus a total; never contains raw matched values. */
export type RedactionSummary = {
  total: number;
  byCategory: Record<RedactionCategory, number>;
};

export type RedactionOptions = {
  /** Opt-in PII redaction of email addresses. */
  redactEmail?: boolean;
  /** Opt-in PII redaction of IPv4/IPv6 addresses. */
  redactIp?: boolean;
};

export type RedactionResult = {
  text: string;
  summary: RedactionSummary;
};

type Layer = {
  category: RedactionCategory;
  pattern: RegExp;
  /** Replacement string, or a function of the match (never receives raw secrets into output). */
  replacement: string | ((...args: unknown[]) => string);
  /** Whether the layer only runs when the matching option is enabled. */
  pii?: "email" | "ip";
};

const SECRET_KEY_NAME = "(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|session[_-]?token|token)";

/**
 * Ordered redaction layers. Order matters: structured blocks and headers first, then
 * connection URLs (so userinfo is masked before any IP layer), then specific token
 * families, then generic key=value assignments, then opt-in PII.
 */
const LAYERS: Layer[] = [
  {
    category: "private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    category: "authorization_header",
    pattern: /(authorization\s*[:=]\s*(?:bearer|basic|digest|token|oauth)\s+)[^\s"']+/gi,
    replacement: "$1[REDACTED]",
  },
  {
    category: "cookie_header",
    pattern: /((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi,
    replacement: "$1[REDACTED_COOKIE]",
  },
  {
    category: "connection_url_credentials",
    pattern: /([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]*):([^\s@]+)@/gi,
    replacement: "$1[REDACTED]:[REDACTED]@",
  },
  {
    category: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  {
    category: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_AWS_KEY]",
  },
  {
    category: "github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    category: "slack_token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SLACK_TOKEN]",
  },
  {
    category: "stripe_key",
    pattern: /\b(?:sk_live|sk_test|rk_live|pk_live)_[A-Za-z0-9]{10,}\b/g,
    replacement: "[REDACTED_STRIPE_KEY]",
  },
  {
    category: "api_key",
    pattern: /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED]",
  },
  {
    category: "secret_assignment",
    pattern: new RegExp(`(${SECRET_KEY_NAME}["']?\\s*[:=]\\s*["']?)[^\\s,;"'\\}]+`, "gi"),
    replacement: "$1[REDACTED]",
  },
  {
    category: "email",
    pii: "email",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: "[REDACTED_EMAIL]",
  },
  {
    category: "ip_address",
    pii: "ip",
    // IPv4 dotted quad, full 8-group IPv6, or compressed IPv6 containing "::".
    // (Deliberately does not match plain times like 12:30:45.)
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}\b|(?:^|(?<=[\s\[,("'=]))(?:[0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{0,4}::(?:[0-9a-fA-F:]*[0-9a-fA-F]|(?:[0-9a-fA-F:]*:)?(?:\d{1,3}\.){3}\d{1,3})?(?=$|[\s\],)"';])/g,
    replacement: "[REDACTED_IP]",
  },
];

/** Empty summary with every category present so the shape is stable for consumers. */
export function emptyRedactionSummary(): RedactionSummary {
  const byCategory = {} as Record<RedactionCategory, number>;
  for (const category of REDACTION_CATEGORIES) byCategory[category] = 0;
  return { total: 0, byCategory };
}

export function mergeRedactionSummaries(...summaries: RedactionSummary[]): RedactionSummary {
  const merged = emptyRedactionSummary();
  for (const summary of summaries) {
    merged.total += summary.total;
    for (const category of REDACTION_CATEGORIES) merged.byCategory[category] += summary.byCategory[category];
  }
  return merged;
}

/**
 * Runs every enabled layer over `text` in order, returning the redacted text plus a
 * structured summary (counts only — never raw matched values).
 */
export function redactText(text: string, options: RedactionOptions = {}): RedactionResult {
  const summary = emptyRedactionSummary();
  let output = text;
  for (const layer of LAYERS) {
    if (layer.pii === "email" && !options.redactEmail) continue;
    if (layer.pii === "ip" && !options.redactIp) continue;
    output = output.replace(layer.pattern, (...args: unknown[]) => {
      summary.byCategory[layer.category] += 1;
      summary.total += 1;
      return typeof layer.replacement === "string"
        ? layer.replacement.replace(/\$(\d+)/g, (_, index) => String(args[Number(index)] ?? ""))
        : (layer.replacement as (...a: unknown[]) => string)(...args);
    });
  }
  return { text: output, summary };
}

/** Object keys whose values are always replaced wholesale, regardless of content shape. */
const SENSITIVE_OBJECT_KEY = new RegExp(`^(${SECRET_KEY_NAME})$`, "i");

/**
 * Recursive structured redaction for JSON-like evidence payloads and prompt inputs:
 * walks objects/arrays, redacts every string, and replaces the whole value of any
 * object key that names a credential. JSON structure (keys, nesting, arrays, non-string
 * scalars) is preserved. Returns the redacted value plus a merged summary.
 */
export function redactValue(value: unknown, options: RedactionOptions = {}): { value: unknown; summary: RedactionSummary } {
  const summaries: RedactionSummary[] = [];
  const walk = (input: unknown, key: string | null): unknown => {
    if (typeof input === "string") {
      const result = redactText(input, options);
      summaries.push(result.summary);
      return result.text;
    }
    if (Array.isArray(input)) return input.map((item) => walk(item, null));
    if (input !== null && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const [childKey, childValue] of Object.entries(input as Record<string, unknown>)) {
        if (typeof childValue === "string" && SENSITIVE_OBJECT_KEY.test(childKey)) {
          // A credential-named key is redacted wholesale even if the value looks benign.
          const summary = emptyRedactionSummary();
          summary.byCategory.secret_assignment = 1;
          summary.total = 1;
          summaries.push(summary);
          out[childKey] = "[REDACTED]";
        } else {
          out[childKey] = walk(childValue, childKey);
        }
      }
      return out;
    }
    return input;
  };
  const redacted = walk(value, null);
  return { value: redacted, summary: mergeRedactionSummaries(...summaries) };
}

/**
 * Backwards-compatible single-shot redaction. Equivalent to `redactText(text).text`
 * with PII layers disabled; prefer {@link redactText} when summary metadata is needed.
 */
export function redact(text: string): string {
  return redactText(text).text;
}

// ---------------------------------------------------------------------------
// Terminal-output sanitization and bounded data minimization.
//
// A compromised or buggy agent can emit ANSI escape sequences, terminal control
// characters or NUL bytes inside diagnostic output. Those must never reach the
// database, the UI, or an LLM prompt: escape sequences can rewrite terminal
// screens, and control characters can confuse downstream parsers. Everything here
// is deterministic and only ever records non-secret counters in
// {@link SanitizationSummary} — raw content is never logged or summarized.
// ---------------------------------------------------------------------------

/**
 * ANSI/VT escape sequences: CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL|ST`),
 * other two-character ESC sequences, and the 8-bit C1 CSI form.
 */
const ANSI_ESCAPE_PATTERN =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]/g;

/**
 * C0 control characters except `\n` (0x0A) and `\t` (0x09), DEL (0x7F) and the C1
 * range (U+0080–U+009F). In a decoded JS string these are single code points, so
 * removing them can never corrupt multi-byte UTF-8 characters.
 */
const CONTROL_CHAR_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g;
const NON_NULL_CONTROL_CHAR_PATTERN = /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g;
const NULL_BYTE_PATTERN = /\x00/g;

/** Non-secret sanitization/minimization counters recorded alongside stored evidence. */
export type SanitizationSummary = {
  ansiEscapesRemoved: number;
  controlCharsRemoved: number;
  nullBytesRemoved: number;
  linesBefore: number;
  linesAfter: number;
  bytesBefore: number;
  bytesAfter: number;
  truncated: boolean;
  /** Diagnostic tool name when the text came from a tool result, else null. */
  tool: string | null;
};

/** Empty summary; `tool` records where the text came from (non-secret metadata). */
export function emptySanitizationSummary(tool: string | null = null): SanitizationSummary {
  return {
    ansiEscapesRemoved: 0,
    controlCharsRemoved: 0,
    nullBytesRemoved: 0,
    linesBefore: 0,
    linesAfter: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    truncated: false,
    tool,
  };
}

const encoder = new TextEncoder();

/** UTF-8 byte length of a string without relying on Node's Buffer. */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

/** Deterministic line count (`""` is zero lines, `"a\n"` is two). */
export function countLines(text: string): number {
  return text.length === 0 ? 0 : text.split("\n").length;
}

/**
 * Strips ANSI escape sequences, terminal control characters (preserving `\n` and
 * `\t`) and NUL bytes from untrusted text. Returns the cleaned text plus counters.
 */
export function sanitizeText(text: string): {
  text: string;
  ansiEscapesRemoved: number;
  controlCharsRemoved: number;
  nullBytesRemoved: number;
} {
  const ansiEscapesRemoved = (text.match(ANSI_ESCAPE_PATTERN) ?? []).length;
  let output = text.replace(ANSI_ESCAPE_PATTERN, "");
  const nullBytesRemoved = (output.match(NULL_BYTE_PATTERN) ?? []).length;
  // Count remaining non-NUL controls directly after stripping ANSI escapes so NUL bytes
  // inside OSC sequences never push controlCharsRemoved negative or undercount controls.
  const controlCharsRemoved = (output.match(NON_NULL_CONTROL_CHAR_PATTERN) ?? []).length;
  output = output.replace(CONTROL_CHAR_PATTERN, "");
  return { text: output, ansiEscapesRemoved, controlCharsRemoved, nullBytesRemoved };
}

/**
 * Deterministic whitespace normalization: CRLF/CR become LF, trailing spaces/tabs
 * are removed per line, and runs of 3+ newlines collapse to a single blank line.
 * Leading indentation and single tabs/spaces inside a line are preserved so aligned
 * command output (df, ss, docker ps) stays readable.
 */
export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n");
}

/** Hard input cap applied before per-tool minimization (chars, not bytes). */
export const MAX_DIAGNOSTIC_INPUT_CHARS = 16_000;

export type DiagnosticMinimizationRule = {
  maxLines: number;
  maxChars: number;
  /** Which end of the output survives line capping: logs keep the newest (tail). */
  keep: "head" | "tail";
};

/**
 * Per-tool minimization rules so superfluous fields/excess lines are trimmed
 * deterministically. Line caps are defense in depth on top of the agent's own caps.
 */
export const DIAGNOSTIC_MINIMIZATION_RULES: Record<string, DiagnosticMinimizationRule> = {
  // journalctl output: newest lines matter most, so keep the tail.
  recent_logs: { maxLines: 100, maxChars: 12_000, keep: "tail" },
  // ss output: one header line plus one line per socket.
  listening_ports: { maxLines: 64, maxChars: 8_000, keep: "head" },
  // docker ps --format: one line per container.
  docker_status: { maxLines: 64, maxChars: 8_000, keep: "head" },
  // systemctl is-active: exactly one short word.
  service_status: { maxLines: 1, maxChars: 200, keep: "head" },
  // df -P: one header line plus one line per mount.
  disk_usage: { maxLines: 33, maxChars: 8_000, keep: "head" },
  // ps sorted by CPU: the most CPU-hungry processes are first, so keep the head.
  top_processes: { maxLines: 64, maxChars: 8_000, keep: "head" },
  // journalctl kernel output: newest lines matter most, so keep the tail.
  oom_events: { maxLines: 100, maxChars: 12_000, keep: "tail" },
  // docker logs: newest lines matter most, so keep the tail.
  docker_logs: { maxLines: 100, maxChars: 12_000, keep: "tail" },
};

export const DEFAULT_MINIMIZATION_RULE: DiagnosticMinimizationRule = { maxLines: 100, maxChars: 12_000, keep: "head" };

/** Resolves the deterministic minimization rule for a diagnostic tool name. */
export function diagnosticMinimizationRule(tool: string): DiagnosticMinimizationRule {
  return DIAGNOSTIC_MINIMIZATION_RULES[tool] ?? DEFAULT_MINIMIZATION_RULE;
}

/**
 * Sanitizes and minimizes one diagnostic tool output: strips ANSI/control/NUL,
 * normalizes whitespace, then applies the per-tool line/char caps deterministically.
 * Returns the minimized text plus a non-secret {@link SanitizationSummary}.
 */
export function minimizeDiagnosticOutput(content: string, tool: string): { text: string; summary: SanitizationSummary } {
  const summary = emptySanitizationSummary(tool);
  summary.bytesBefore = utf8ByteLength(content);
  summary.linesBefore = countLines(content);

  const rule = diagnosticMinimizationRule(tool);
  let text =
    content.length > MAX_DIAGNOSTIC_INPUT_CHARS
      ? rule.keep === "tail"
        ? content.slice(content.length - MAX_DIAGNOSTIC_INPUT_CHARS)
        : content.slice(0, MAX_DIAGNOSTIC_INPUT_CHARS)
      : content;
  if (text.length < content.length) summary.truncated = true;

  const sanitized = sanitizeText(text);
  summary.ansiEscapesRemoved += sanitized.ansiEscapesRemoved;
  summary.controlCharsRemoved += sanitized.controlCharsRemoved;
  summary.nullBytesRemoved += sanitized.nullBytesRemoved;
  text = normalizeWhitespace(sanitized.text);

  const lines = text.length === 0 ? [] : text.split("\n");
  if (lines.length > rule.maxLines) {
    text = (rule.keep === "tail" ? lines.slice(lines.length - rule.maxLines) : lines.slice(0, rule.maxLines)).join("\n");
    summary.truncated = true;
  }
  if (text.length > rule.maxChars) {
    text = rule.keep === "tail" ? text.slice(text.length - rule.maxChars) : text.slice(0, rule.maxChars);
    summary.truncated = true;
  }

  summary.linesAfter = countLines(text);
  summary.bytesAfter = utf8ByteLength(text);
  return { text, summary };
}

/**
 * Sanitizes arbitrary incoming evidence text (any source, not just tool output):
 * strips ANSI/control/NUL, normalizes whitespace. Callers layer `redactText` and
 * their own size cap on top. Returns the cleaned text plus non-secret counters.
 */
export function sanitizeEvidenceText(content: string): { text: string; summary: SanitizationSummary } {
  const summary = emptySanitizationSummary(null);
  summary.bytesBefore = utf8ByteLength(content);
  summary.linesBefore = countLines(content);
  const sanitized = sanitizeText(content);
  summary.ansiEscapesRemoved += sanitized.ansiEscapesRemoved;
  summary.controlCharsRemoved += sanitized.controlCharsRemoved;
  summary.nullBytesRemoved += sanitized.nullBytesRemoved;
  const text = normalizeWhitespace(sanitized.text);
  summary.linesAfter = countLines(text);
  summary.bytesAfter = utf8ByteLength(text);
  return { text, summary };
}
