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

test("masking proves presence and length without emitting the value", () => {
  const out = redact({ login_password: "hunter2" }) as Record<string, string>;

  assert.ok(!out.login_password.includes("hunter2"));
  // Length is the point of masking over dropping — it says the field arrived
  // and was non-empty, which is what you need while debugging.
  assert.match(out.login_password, /7 chars/);
  assert.match(out.login_password, /#[0-9a-f]{6}/);
});

test("no character of a masked value leaks, not even first/last", () => {
  const secret = "Zq7!vBn2xW";
  const dumped = formatForLog({ password: secret });

  // Rules out the "hu***r2" convention: fine for a long token, a real leak
  // for a short password.
  for (let i = 0; i < secret.length; i++) {
    for (let j = i + 2; j <= secret.length; j++) {
      const fragment = secret.slice(i, j);
      assert.ok(!dumped.includes(fragment), `leaked fragment "${fragment}": ${dumped}`);
    }
  }
});

test("identical secrets fingerprint alike, different ones do not", () => {
  const a = redact({ password: "same" }) as Record<string, string>;
  const b = redact({ password: "same" }) as Record<string, string>;
  const c = redact({ password: "different" }) as Record<string, string>;

  // Lets you see "the password changed between these two calls" in a log.
  assert.equal(a.password, b.password);
  assert.notEqual(a.password, c.password);
});

test("an empty secret is distinguishable from a present one", () => {
  const out = redact({ password: "" }) as Record<string, string>;

  // "You passed an empty password" is a real bug worth being able to see.
  assert.match(out.password, /empty/);
});

test("a non-string under a sensitive key is masked by type, not content", () => {
  const dumped = formatForLog({ credentials: { password: "hunter2", user: "eric" } });

  assert.ok(!dumped.includes("hunter2"));
  assert.ok(!dumped.includes("eric"), "must not descend into a sensitive container");
  assert.ok(dumped.includes("object"));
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
