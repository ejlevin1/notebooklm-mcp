# Fork changelog

Changes in this fork relative to upstream
[PleasePrompto/notebooklm-mcp](https://github.com/PleasePrompto/notebooklm-mcp) at `50b3e7f`
(*"feat: v2.0.0 — multilingual selector overhaul, async audio workflow, MCP-spec descriptions"*,
2026-05-01), which is the newest upstream commit and the code published as `notebooklm-mcp@2.0.0`.

**Everything below is other people's work.** The fixes come from pull requests opened against
upstream that were never merged. They are merged here with their original commits and authorship
intact — `git log` credits the people who wrote them, not this fork. This fork's only original
contributions are the conflict resolution, one hand-applied backport, and the documentation.

---

## Why the fork exists

Google renamed NotebookLM to **Gemini Notebook** on **2026-07-16** and moved it to
`notebook.google.com`; `notebooklm.google.com` now 301-redirects there. Gemini 2.5 changed the
answer DOM at the same time. Three independent code paths in v2.0.0 break as a result:

| Symptom | Cause | Upstream issues |
|---|---|---|
| `setup_auth` polls for its full 10 minutes and returns `Authentication failed or was cancelled`, even though the user signed in successfully | login detection is `currentUrl.startsWith("https://notebooklm.google.com/")` at five sites. `"notebook."` does not start with `"notebooklm."`, so the condition can never be true | [#76](https://github.com/PleasePrompto/notebooklm-mcp/issues/76), [#83](https://github.com/PleasePrompto/notebooklm-mcp/issues/83) |
| `ask_question` returns the literal string `"Thoughts"`, or Gemini's planning prose, instead of the answer | Gemini 2.5 renders a collapsed reasoning panel *inside* the same `.message-text-content` node as the answer. It is stable while the model works, so the stability poller latches onto it and calls it final | [#74](https://github.com/PleasePrompto/notebooklm-mcp/issues/74), [#78](https://github.com/PleasePrompto/notebooklm-mcp/issues/78), [#84](https://github.com/PleasePrompto/notebooklm-mcp/issues/84) |
| `add_source` times out on any notebook that already has sources | `Selectors.sources.overlayPane` is `[role="dialog"]` and the code takes `.first()`. The page carries a hidden emoji picker that also has `role="dialog"` and precedes the real modal | [#63](https://github.com/PleasePrompto/notebooklm-mcp/issues/63), [#85](https://github.com/PleasePrompto/notebooklm-mcp/issues/85) |

[#88](https://github.com/PleasePrompto/notebooklm-mcp/issues/88) documents all three together and
is the best single read on the breakage.

The first failure is the one that makes the package unusable rather than merely degraded: there is
no way to complete first-time authentication, and the error message points at the login — so the
natural reaction is to sign in again, which can never help.

---

## Applied

### Authentication — [PR #90](https://github.com/PleasePrompto/notebooklm-mcp/pull/90)

Adds `isNotebookLmUrl()` to `config.ts` and routes all five hardcoded host checks in
`auth-manager.ts` through it. Accepts both hosts, so it keeps working whichever one the browser
lands on and does not break if Google retires either. Compares the parsed hostname rather than
doing a substring match, so a lookalike host cannot match. Also repoints `continue=` in
`NOTEBOOKLM_AUTH_URL` at the new host.

### Authentication — parts of [PR #80](https://github.com/PleasePrompto/notebooklm-mcp/pull/80), hand-applied

PR #80 solves the same problem as #90 and could not be merged alongside it, but it covers two
things #90 does not. Both were applied by hand on top of #90:

- **`/login` is excluded from the host check.** An unauthenticated visit to `notebook.google.com`
  redirects to `/login?continue=…` — a valid host, but precisely the page that means *not signed in
  yet*. Without the exclusion, login detection can fire on the pre-auth page and persist browser
  state before the session cookie exists.
- **`restoreSessionStorage` accepts either notebook host.** It used to require the page origin to
  equal the origin of the stored notebook URL. Since the rebrand those routinely differ — a
  notebook URL saved as `notebooklm.google.com` lands on `notebook.google.com` after the redirect —
  so the exact-origin comparison never matched and sessionStorage was silently never restored.

### Answer extraction — [PR #86](https://github.com/PleasePrompto/notebooklm-mcp/pull/86)

Reads the answer **structurally**: only the non-reasoning children of `.message-text-content`, with
text that did not come out of `labs-tailwind-doc-viewer` held back while the turn is still running.
Adds a bounded acceptance gate keyed on whether the chat textarea is still disabled — the cheapest
"generation finished" signal available — with a ceiling so a stuck textarea cannot hang the poll.
Filtering happens at read time and never mutates the DOM, so citation extraction stays intact.

Every rule keys on DOM structure or a Material icon, never on a localized word. Ships 29 tests with
DOM fixtures captured from the live site.

### Add-source dialog — [PR #79](https://github.com/PleasePrompto/notebooklm-mcp/pull/79)

Scopes the overlay selectors to `.mat-mdc-dialog-container[role="dialog"]`; the hidden emoji picker
does not carry that class, so `.first()` resolves to the real modal. Also re-checks overlay
visibility after a click hit-target timeout — the click frequently lands even though Playwright
reports a timeout, because the dialog's own backdrop covers the button while the actionability
check retries.

Only the `selectors.ts` and `sources.ts` halves of this PR are taken; see *Conflicts* below.

### stdout hygiene — [PR #60](https://github.com/PleasePrompto/notebooklm-mcp/pull/60)

`console.log` → `console.error` in the CLI handler. On the stdio transport, stdout carries the MCP
JSON-RPC framing; anything else written there corrupts it.

---

## Rejected

Not a judgement on the work — several are good patches that simply lose to a better fix for the
same bug, or address something this fork does not need.

| PR | Why not |
|---|---|
| [#75](https://github.com/PleasePrompto/notebooklm-mcp/pull/75), [#82](https://github.com/PleasePrompto/notebooklm-mcp/pull/82) | Detect the reasoning trace by matching English text — gerund headers, first-person planning prose. Works, but only for an English UI and only until Gemini rewords. #86 solves the same problem structurally and locale-independently. |
| [#61](https://github.com/PleasePrompto/notebooklm-mcp/pull/61) | ~2 300-line refactor with a diagnostic harness. Too much surface for a fork that has to stay easy to re-patch. |
| [#66](https://github.com/PleasePrompto/notebooklm-mcp/pull/66), [#55](https://github.com/PleasePrompto/notebooklm-mcp/pull/55), [#53](https://github.com/PleasePrompto/notebooklm-mcp/pull/53) | Add-source selectors anchored on English UI strings (`:has-text("Upload files")` and similar). #79 is language-agnostic. |
| [#81](https://github.com/PleasePrompto/notebooklm-mcp/pull/81) | Overlaps both fixes, but its auth half lacks the `/login` guard and the sessionStorage fix. |
| [#51](https://github.com/PleasePrompto/notebooklm-mcp/pull/51), [#79 i18n parts](https://github.com/PleasePrompto/notebooklm-mcp/pull/79) | Japanese / Turkish selector coverage — harmless, kept where it rode along, but not a driver. |
| [#57](https://github.com/PleasePrompto/notebooklm-mcp/pull/57) | Per-session `Server` instances for HTTP multi-client. Real bug, but this fork runs stdio. |
| [#67](https://github.com/PleasePrompto/notebooklm-mcp/pull/67), [#71](https://github.com/PleasePrompto/notebooklm-mcp/pull/71) | `create_notebook` / `delete_notebook` — new features, not fixes. |
| [#47](https://github.com/PleasePrompto/notebooklm-mcp/pull/47), [#54](https://github.com/PleasePrompto/notebooklm-mcp/pull/54), [#65](https://github.com/PleasePrompto/notebooklm-mcp/pull/65) | Graceful shutdown, gitignore, lint. Fine, but not needed to make the thing work. |

Known-open and **not** addressed here: the i18n issue where non-Latin notebook names produce empty
IDs ([#89](https://github.com/PleasePrompto/notebooklm-mcp/issues/89)), and the follow-up citation
tooltip intercepting pointer events ([#48](https://github.com/PleasePrompto/notebooklm-mcp/issues/48)).

---

## Conflicts

One, in `src/notebooklm/chat.ts`. PR #79 adds its own `isStillThinking()` helper — the same idea as
#86's structural read, but simpler. Resolved in favour of #86, which handles the case more
thoroughly and carries tests. Only #79's `selectors.ts` and `sources.ts` changes were kept.

---

## Verified

On the patched build, 2026-08-07, macOS, Node 25, bundled Patchright Chromium (no system Chrome):

- `npm test` — 29/29 pass
- `setup_auth` — `Login successful! NotebookLM URL detected.` in ~66 s
- `get_health` — `authenticated: true`, persists across process restarts
- `ask_question` — real answer in 64 s, no reasoning trace, correctly enumerated a 26-source notebook

**Not verified end to end:** `add_source` (PR #79 is applied but was not exercised against a live
notebook), the `source_format` citation modes, HTTP transport, and audio generation.

---

## Maintaining this

Upstream is not shipping fixes, so this will break again when Google next changes the UI, and
nobody upstream will catch it. When that happens: check the upstream issue tracker for a fresh
diagnosis, apply it to `src/`, `npm run build`, `npm test`, and add a section here.

If upstream ever revives, these patches should go home — this fork exists to be unnecessary.
