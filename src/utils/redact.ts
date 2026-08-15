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
 *
 * Sensitive values are MASKED rather than dropped — `[REDACTED 8 chars
 * #a1b2c3]` — so a debug log still shows that the field arrived, how long it
 * was, and whether it changed between calls, which is most of what the field
 * is worth during debugging. No characters of the value are ever emitted.
 */

import { createHash, randomBytes } from "crypto";

/** Any key containing one of these (case-insensitive) has its value masked. */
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

/**
 * Per-process salt for value fingerprints.
 *
 * Without it, a fingerprint is a confirmation oracle: 24 bits of unsalted
 * SHA-256 over a password is enough for anyone holding the log to brute-force
 * a dictionary and check for a match. Salting keeps the fingerprint useful for
 * "is this the same value as the line above?" within one run, while making it
 * meaningless to anyone who only has the log.
 *
 * Regenerated every start, so fingerprints deliberately do NOT correlate
 * across runs.
 */
const FINGERPRINT_SALT = randomBytes(16);

/**
 * Mask a sensitive value: prove it was present, show how long it was, and
 * give it a comparable fingerprint — without emitting any of its characters.
 *
 * Deliberately no "first/last N characters" reveal. That convention is fine
 * for a long high-entropy token but not for a Google password, and this
 * denylist covers both with one policy.
 *
 * Length itself is a small disclosure; it is the point of masking rather than
 * dropping the field, and is far less sensitive than the content.
 */
function mask(value: unknown): string {
  if (typeof value !== "string") {
    // Objects/arrays under a sensitive key: say what it was, not what it held.
    return `[REDACTED ${Array.isArray(value) ? "array" : typeof value}]`;
  }
  if (value.length === 0) return "[REDACTED empty]";

  const fingerprint = createHash("sha256")
    .update(FINGERPRINT_SALT)
    .update(value)
    .digest("hex")
    .slice(0, 6);

  return `[REDACTED ${value.length} chars #${fingerprint}]`;
}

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
      out[key] = isSensitiveKey(key) ? mask(item) : redact(item, depth + 1);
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
