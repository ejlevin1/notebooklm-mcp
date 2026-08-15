/**
 * Progress heartbeat during the answer wait.
 *
 * MCP gives a server no way to declare "this tool is slow" — tool annotations
 * carry no duration field. The only standard lever is `notifications/progress`:
 * clients MAY reset their request-timeout clock when one arrives (spec, Basic >
 * Lifecycle > Timeouts). A tool that goes silent for minutes gives the client
 * nothing to reset, so a legitimate long answer is indistinguishable from a
 * hang.
 *
 * See MCP_TOOL_TIMEOUT.md for the client half of the same contract.
 *
 * Run: `npm test`
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { createProgressHeartbeat, describeWaitState } from "../src/notebooklm/chat.js";

/** Controllable clock, so these tests never depend on wall time. */
function fakeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

test("the first heartbeat waits for the interval rather than firing instantly", async () => {
  const clock = fakeClock();
  const sent: string[] = [];
  const beat = createProgressHeartbeat({
    onProgress: async (m) => void sent.push(m),
    intervalMs: 5000,
    timeoutMs: 600_000,
    now: clock.now,
  });

  await beat("Answer is streaming");
  assert.equal(sent.length, 0, "no notification before the interval elapses");

  clock.advance(5000);
  await beat("Answer is streaming");
  assert.equal(sent.length, 1);
});

test("heartbeats are rate limited to one per interval", async () => {
  const clock = fakeClock();
  const sent: string[] = [];
  const beat = createProgressHeartbeat({
    onProgress: async (m) => void sent.push(m),
    intervalMs: 5000,
    timeoutMs: 600_000,
    now: clock.now,
  });

  // The poll loop runs every 750ms; without throttling a 10-minute wait would
  // emit ~800 notifications.
  for (let i = 0; i < 40; i++) {
    clock.advance(750);
    await beat("Answer is streaming");
  }

  // 40 polls = 30s of wall time. Beats land at 5250, 10500, 15750, 21000 and
  // 26250ms — the poll cadence does not divide the interval, so a beat fires
  // on the first poll at or past each 5s boundary.
  assert.equal(sent.length, 5, "40 polls must collapse to 5 notifications");
});

test("a heartbeat reports elapsed seconds against the timeout ceiling", async () => {
  const clock = fakeClock();
  const calls: { progress?: number; total?: number }[] = [];
  const beat = createProgressHeartbeat({
    onProgress: async (_m, progress, total) => void calls.push({ progress, total }),
    intervalMs: 5000,
    timeoutMs: 600_000,
    now: clock.now,
  });

  clock.advance(30_000);
  await beat("Gemini is reasoning");

  // Lets a client render a real bar instead of an unbounded spinner.
  assert.deepEqual(calls[0], { progress: 30, total: 600 });
});

test("a failing notification channel never breaks the answer wait", async () => {
  const clock = fakeClock();
  const beat = createProgressHeartbeat({
    onProgress: async () => {
      throw new Error("transport closed");
    },
    intervalMs: 5000,
    timeoutMs: 600_000,
    now: clock.now,
  });

  // A disconnected client must not destroy an answer that is arriving fine.
  clock.advance(5000);
  await assert.doesNotReject(() => beat("Answer is streaming"));
});

test("no callback means no work and no crash", async () => {
  const clock = fakeClock();
  const beat = createProgressHeartbeat({
    intervalMs: 5000,
    timeoutMs: 600_000,
    now: clock.now,
  });

  // ask_question without a progressToken: the client gets no notifications and
  // the wait proceeds normally.
  clock.advance(60_000);
  await assert.doesNotReject(() => beat("Answer is streaming"));
});

test("wait states name what is actually blocking", () => {
  const base = { text: null, reasoningPresent: false, generating: false, fromAnswerViewer: false };

  assert.match(
    describeWaitState({ ...base, reasoningPresent: true }, null),
    /reasoning/i,
    "the reasoning window is the longest silence and must be named"
  );
  assert.match(describeWaitState({ ...base, generating: true }, "partial"), /streaming/i);
  assert.match(describeWaitState(base, "some settled text"), /settling/i);
  assert.match(describeWaitState(base, null), /waiting/i);
});

test("a loading placeholder reports work, not a settled answer", () => {
  // "Thinking…" is stable text; reporting it as settling would be misleading.
  const state = describeWaitState(
    { text: "Thinking...", reasoningPresent: false, generating: false, fromAnswerViewer: false },
    "Thinking..."
  );

  assert.match(state, /working/i);
});
