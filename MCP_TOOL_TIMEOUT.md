# Audit: MCP client request-timeout and progress-notification handling

A reusable prompt for auditing an **MCP client** implementation. Hand the
section below to an agent working in the client's repository.

## Why this exists

MCP has no way for a server to publish a per-tool timeout. `ToolAnnotations`
carries only `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint` and
`openWorldHint` — no duration field — and that has been true from the
2025-03-26 spec through 2026-07-28. (`SEP-1984` proposes a `slowExecutionHint`
but is an open draft, and `ttlMs`/`cacheScope` on `tools/list` are about
caching the _listing_, not the call.)

The mechanism that does exist is **progress notifications resetting the
client's timeout clock**. A slow tool stays alive only if the server emits
progress _and_ the client honours it — so when a long call dies, the bug can be
on either side. This prompt checks the client half.

The `io.modelcontextprotocol/tasks` extension is the purpose-built answer for
genuinely long-running work, but it requires a recent SDK and client support on
both ends; progress is what works today.

---

## The prompt

```markdown
# Audit: MCP client request-timeout and progress-notification handling

You are auditing an **MCP client** implementation in this repository. Do not
change behavior yet — read the code and report findings. Cite `file:line` and
quote the deciding lines for every claim.

## The logic that SHOULD be implemented

From the MCP specification (Basic > Lifecycle > Timeouts, and Cancellation):

1. The client SHOULD apply a timeout to **every** request it sends.
2. The timeout SHOULD be configurable **per request**, not only globally.
3. When a request exceeds its timeout, the client SHOULD:
   a. send a `notifications/cancelled` for that request id, **and**
   b. stop waiting for a response and surface a timeout error.
4. The client MAY **reset the timeout clock** when it receives a
   `notifications/progress` whose `progressToken` matches that in-flight
   request. This is the mechanism by which a slow server keeps a long call
   alive.
5. The client SHOULD **always enforce a maximum total timeout**, regardless of
   how many progress notifications arrive, so a misbehaving or malicious
   server cannot keep a request alive forever.

So the correct design is **two independent clocks per request**:

- an _idle_ timer, reset on each matching progress notification
- an _absolute cap_ measured from when the request was sent, never reset

The request fails when **either** expires. Missing the second clock is the most
common and most serious defect: it converts "slow server" into "client hangs
forever".

## What to determine

Answer each of these explicitly with evidence, or state that the code does not
implement it:

1. **Is there a per-request timeout at all?** Where is it set, what is the
   default, and what units? (Flag any ms/seconds confusion.)
2. **Can it be overridden per call?** Or is it only a global/per-server value?
   If there are several layers (per-call, per-server config, default), what is
   the precedence, and is it actually applied in that order?
3. **Is the idle timer reset on progress?** Find the `notifications/progress`
   handler and trace whether it touches the timer.
4. **Is the reset correlated by `progressToken`?** A reset must only affect the
   request that owns that token. Check for: resetting a global timer, resetting
   the wrong request, or resetting on _any_ inbound traffic (pings, keepalives,
   unrelated notifications) rather than progress specifically.
5. **Is there an absolute cap that progress cannot extend?** If yes: is it
   measured from request send time, or accidentally from the last reset (which
   makes it not a cap)? If no cap exists, say so plainly — this is the headline
   finding.
6. **On timeout, is `notifications/cancelled` actually sent** with the correct
   request id, before/as the error is surfaced? A client that gives up silently
   leaves the server doing work forever.
7. **Is a late response to a cancelled/timed-out request ignored** rather than
   resolving a settled promise, logging an error, or crashing?
8. **Are timers cleared on normal completion and on error?** Look for leaked
   timers that later fire and emit a spurious cancellation.
9. **What happens to progress for an unknown or already-settled token?** It
   should be ignored quietly, not throw and not reset another request's timer.
10. **Race handling:** progress arriving concurrently with timeout expiry.
    Whichever wins, the request must settle exactly once.
11. **Transport differences:** if both stdio and streamable HTTP/SSE are
    supported, does the timeout apply per request in both? For HTTP, check
    whether a separate socket/response timeout can kill a long call even while
    progress is flowing — that would silently defeat the whole mechanism.
12. **Does the client send a `progressToken`** in `_meta` on outgoing requests
    at all? If it never sends one, servers cannot send progress, and rule 4 is
    dead code no matter how well it is written.

## Output

For each of the 12 points: **PASS / FAIL / NOT IMPLEMENTED / UNCLEAR**, with
`file:line` and a short quote. Then:

- **Ranked defects.** For each, give a concrete failure scenario: specific
  server behavior → observable client outcome (hang, premature timeout, leaked
  work, crash).
- **The two-clock question answered directly:** does this client hang forever
  against a server that emits progress indefinitely and never responds?
- **Missing test coverage**, as a list of tests worth adding. At minimum:
  - progress extends a call beyond the idle timeout
  - progress does NOT extend it beyond the absolute cap
  - timeout emits `notifications/cancelled` with the right id
  - progress for an unrelated/stale token does not extend this request
  - a response arriving after timeout is ignored

Do not propose fixes until the report is complete. Report what the code does,
not what it intends to do.
```

---

## Two notes on using it

**Point 12 silently invalidates everything else.** If the client never puts a
`progressToken` in outgoing `_meta`, the server is not permitted to send
progress, so the reset logic never runs however correct it looks. Check it
first.

**Point 5 is where the real bug usually is.** The spec makes the reset a `MAY`
and the cap a `SHOULD`, so implementations tend to build the crowd-pleasing
half (progress keeps my call alive) and skip the defensive half. The tell is a
cap recomputed from the last reset — it reads like a cap and functions as none.

## The server side of the same contract

A client that implements all 12 points still times out if the server goes
silent. A server with a long-running tool should emit progress **during** the
slow work, not only before it starts. In this repository that is
`waitForStableAnswer` in `src/notebooklm/chat.ts`, which heartbeats while
polling for a NotebookLM answer.

## References

- [Lifecycle — Timeouts (2025-11-25)](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-11-25/basic/lifecycle.mdx)
- [Tasks utility and `execution.taskSupport`](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
- [SEP-1984: Comprehensive Tool Annotations (`slowExecutionHint`, open draft)](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1984)
- [SEP-1391: Long-Running Operations](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1391)
- [The 2026-07-28 Specification — Tasks moved to an extension](https://blog.modelcontextprotocol.io/posts/2026-07-28/)
- [Tool Annotations as Risk Vocabulary — when to use `_meta`](https://blog.modelcontextprotocol.io/posts/2026-03-16-tool-annotations/)
