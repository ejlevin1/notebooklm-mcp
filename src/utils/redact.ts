/**
 * Redaction for debug logging.
 *
 * `NOTEBOOKLM_LOG_LEVEL=debug` dumps whole tool arguments and results to
 * stderr, and many MCP clients persist stderr to a log file on disk. This
 * server accepts a Google password via config (`LOGIN_PASSWORD`), and answers
 * can carry whatever the user's notebooks contain — so nothing reaches the log
 * without passing through here first.
 *
 * The key list is deliberately a DENYLIST match on substrings rather than
 * exact names: a future `google_password` or `authToken` field should redact
 * by default. Getting this wrong writes credentials to disk permanently, so it
 * errs toward over-redaction.
 */

/** Any key containing one of these (case-insensitive) has its value replaced. */
const SENSITIVE_KEY_PATTERNS = [
  "password",
  "passwd",
  "secret",
  "token",
  "apikey",
  "api_key",
  "auth",
  "credential",
  "cookie",
  "session_storage",
  "sessionstorage",
] as const;

const REDACTED = "[REDACTED]";

/** Longest string kept verbatim; answers and summaries can run to pages. */
const MAX_STRING_LENGTH = 800;

/** Longest array kept verbatim, so a 200-source notebook cannot flood the log. */
const MAX_ARRAY_LENGTH = 25;

/** Guard against a cyclic or pathologically deep structure. */
const MAX_DEPTH = 6;

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-\s]/g, "_");
  return SENSITIVE_KEY_PATTERNS.some((pattern) => normalized.includes(pattern));
}

function truncate(value: string): string {
  if (value.length <= MAX_STRING_LENGTH) return value;
  return `${value.slice(0, MAX_STRING_LENGTH)}… (+${value.length - MAX_STRING_LENGTH} chars)`;
}

/**
 * Deep-copy `value` with sensitive fields replaced and long strings/arrays
 * truncated. Never throws: logging must not be able to fail a tool call.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === "string") return truncate(value);
  if (typeof value === "number" || typeof value === "boolean") return value;

  if (depth >= MAX_DEPTH) return "[depth limit]";

  if (Array.isArray(value)) {
    const head = value.slice(0, MAX_ARRAY_LENGTH).map((item) => redact(item, depth + 1));
    return value.length > MAX_ARRAY_LENGTH
      ? [...head, `… (+${value.length - MAX_ARRAY_LENGTH} more)`]
      : head;
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redact(item, depth + 1);
    }
    return out;
  }

  // Functions, symbols, bigints — not expected in MCP payloads.
  return `[${typeof value}]`;
}

/**
 * Redact and serialise for a single log line. Falls back to a marker rather
 * than throwing on a value JSON cannot represent (a cycle, most likely).
 */
export function formatForLog(value: unknown): string {
  try {
    return JSON.stringify(redact(value)) ?? String(value);
  } catch {
    return "[unserialisable]";
  }
}
