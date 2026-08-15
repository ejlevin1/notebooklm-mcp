/**
 * Debug logging and its redaction.
 *
 * `NOTEBOOKLM_LOG_LEVEL=debug` writes whole tool arguments and results to
 * stderr, and MCP clients routinely persist stderr to a file. This server
 * accepts a Google password via config, so a redaction miss writes a
 * credential to disk permanently. These tests exist to make that failure
 * loud.
 *
 * Run: `npm test`
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { redact, formatForLog } from "../src/utils/redact.js";
import { Logger } from "../src/utils/logger.js";

test("credential-bearing keys are redacted, whatever they are called", () => {
  const dumped = formatForLog({
    login_password: "hunter2",
    LOGIN_PASSWORD: "hunter2",
    googlePassword: "hunter2",
    apiKey: "sk-abcdef",
    api_key: "sk-abcdef",
    authToken: "ghp_xyz",
    authorization: "Bearer abc",
    sessionStorage: { SID: "abc" },
    cookies: [{ name: "SID", value: "secret" }],
    refresh_credential: "abc",
  });

  for (const leaked of ["hunter2", "sk-abcdef", "ghp_xyz", "Bearer abc", "secret"]) {
    assert.ok(!dumped.includes(leaked), `leaked ${leaked} into the log: ${dumped}`);
  }
});

test("ordinary fields survive redaction", () => {
  const out = redact({ question: "What is the Agent SDK?", notebook_id: "claude-code" }) as Record<
    string,
    unknown
  >;

  assert.equal(out.question, "What is the Agent SDK?");
  assert.equal(out.notebook_id, "claude-code");
});

test("nested credentials are redacted too", () => {
  const dumped = formatForLog({
    browser_options: { headless: true, credentials: { password: "hunter2" } },
  });

  assert.ok(!dumped.includes("hunter2"));
  assert.ok(dumped.includes("headless"));
});

test("long strings are truncated so an answer cannot flood the log", () => {
  const out = redact({ answer: "x".repeat(5000) }) as Record<string, string>;

  assert.ok(out.answer.length < 1000);
  assert.match(out.answer, /\+\d+ chars/);
});

test("long arrays are truncated", () => {
  const out = redact({ sources: Array.from({ length: 200 }, (_, i) => `source ${i}`) }) as Record<
    string,
    unknown[]
  >;

  assert.ok(out.sources.length <= 26);
  assert.match(String(out.sources.at(-1)), /\+\d+ more/);
});

test("a cyclic structure logs a marker instead of throwing", () => {
  // Logging must never be able to fail a tool call.
  const cyclic: Record<string, unknown> = { name: "loop" };
  cyclic.self = cyclic;

  assert.doesNotThrow(() => formatForLog(cyclic));
});

test("log levels gate output — debug is off unless asked for", () => {
  assert.equal(new Logger("info").isEnabled("debug"), false);
  assert.equal(new Logger("info").isEnabled("info"), true);
  assert.equal(new Logger("debug").isEnabled("debug"), true);
  assert.equal(new Logger("error").isEnabled("warn"), false);
  assert.equal(new Logger("error").isEnabled("error"), true);
  assert.equal(new Logger("silent").isEnabled("error"), false);
});

test("setEnabled(false) silences, and re-enabling does not promote to debug", () => {
  const logger = new Logger("info");

  logger.setEnabled(false);
  assert.equal(logger.getLevel(), "silent");

  logger.setEnabled(true);
  assert.equal(logger.isEnabled("debug"), false, "must not become verbose on re-enable");
});
