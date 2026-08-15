/**
 * `sync_notebooks` — importing an account's notebooks into the local library.
 *
 * The library is a LOCAL registry that starts empty even when auth works, so
 * `list_notebooks` returning nothing is not an auth failure. `syncNotebooks()`
 * is what fills it from the NotebookLM home page.
 *
 * These tests cover the merge half (pure, no browser). The scrape half lives
 * in `notebooklm/notebooks.ts` and needs a live page — `scripts/probe-notebook-sync.ts`
 * exercises that against a real account.
 *
 * Every library here is constructed with an explicit temp path. Without one it
 * resolves to `CONFIG.dataDir`, which `env-paths` points at the user's real
 * data directory — and XDG_DATA_HOME does NOT redirect that on macOS, so the
 * tests would read and write the user's actual library.
 *
 * Run: `npm test`
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NotebookLibrary } from "../src/library/notebook-library.js";
import { extractNotebookUuid } from "../src/config.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nblm-sync-test-"));

// Synthetic — shaped like a real NotebookLM uuid, but deliberately not one.
const UUID_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const UUID_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

function url(uuid: string): string {
  return `https://notebook.google.com/notebook/${uuid}`;
}

let counter = 0;

/** A library on its own empty file, isolated from the user's real one. */
function freshLibrary(): NotebookLibrary {
  return new NotebookLibrary(path.join(tmpRoot, `library-${counter++}.json`));
}

test("sync imports discovered notebooks and activates the first one", () => {
  const library = freshLibrary();

  const result = library.syncNotebooks([
    { url: url(UUID_A), name: "Claude Code Manual" },
    { url: url(UUID_B), name: "C# to Rust" },
  ]);

  assert.equal(result.added.length, 2);
  assert.equal(result.skipped.length, 0);
  assert.equal(library.listNotebooks().length, 2);
  assert.equal(library.getActiveNotebook()?.name, "Claude Code Manual");
});

test("sync is idempotent — a second run adds nothing", () => {
  const library = freshLibrary();
  const discovered = [{ url: url(UUID_A), name: "Claude Code Manual" }];

  library.syncNotebooks(discovered);
  const second = library.syncNotebooks(discovered);

  assert.equal(second.added.length, 0);
  assert.equal(second.unchanged.length, 1);
  assert.equal(library.listNotebooks().length, 1);
});

test("identity is the uuid, not the URL — host and authuser suffix are ignored", () => {
  const library = freshLibrary();
  library.syncNotebooks([{ url: url(UUID_A), name: "Claude Code Manual" }]);

  // Same notebook reached via the legacy host, with an account suffix.
  const result = library.syncNotebooks([
    {
      url: `https://notebooklm.google.com/notebook/${UUID_A}?authuser=2`,
      name: "Claude Code Manual",
    },
  ]);

  assert.equal(result.added.length, 0, "must not double-register the same notebook");
  assert.equal(result.unchanged.length, 1);
});

test("a rename on Google's side is ignored unless updateNames is set", () => {
  const library = freshLibrary();
  library.syncNotebooks([{ url: url(UUID_A), name: "Old Name" }]);

  const kept = library.syncNotebooks([{ url: url(UUID_A), name: "New Name" }]);
  assert.equal(kept.renamed.length, 0);
  assert.equal(library.listNotebooks()[0].name, "Old Name");

  const renamed = library.syncNotebooks([{ url: url(UUID_A), name: "New Name" }], {
    updateNames: true,
  });
  assert.equal(renamed.renamed.length, 1);
  assert.equal(library.listNotebooks()[0].name, "New Name");
});

test("sync never deletes — a notebook missing from the scrape survives", () => {
  const library = freshLibrary();
  library.syncNotebooks([
    { url: url(UUID_A), name: "Claude Code Manual" },
    { url: url(UUID_B), name: "C# to Rust" },
  ]);

  // A scrape that under-reports (lazy render, partial load) must not wipe
  // curated entries — description/topics cannot be recovered from the page.
  library.syncNotebooks([{ url: url(UUID_A), name: "Claude Code Manual" }]);

  assert.equal(library.listNotebooks().length, 2);
});

test("user-curated metadata survives a re-sync", () => {
  const library = freshLibrary();
  const { added } = library.syncNotebooks([{ url: url(UUID_A), name: "Claude Code Manual" }]);
  library.updateNotebook({
    id: added[0].id,
    description: "Everything about the Claude Code CLI",
    topics: ["cli", "agents"],
  });

  library.syncNotebooks([{ url: url(UUID_A), name: "Claude Code Manual" }]);

  const entry = library.getNotebook(added[0].id);
  assert.equal(entry?.description, "Everything about the Claude Code CLI");
  assert.deepEqual(entry?.topics, ["cli", "agents"]);
});

test("same-titled notebooks in one batch get distinct ids", () => {
  const library = freshLibrary();

  // Two "Untitled notebook" cards is the common real-world case; uniqueness is
  // checked against the pending batch, not just what is already saved.
  const result = library.syncNotebooks([
    { url: url(UUID_A), name: "Untitled notebook" },
    { url: url(UUID_B), name: "Untitled notebook" },
  ]);

  assert.equal(result.added.length, 2);
  assert.notEqual(result.added[0].id, result.added[1].id);
});

test("a URL carrying no notebook uuid is skipped with a reason", () => {
  const library = freshLibrary();

  const result = library.syncNotebooks([{ url: "https://notebook.google.com/", name: "Home" }]);

  assert.equal(result.added.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /uuid/i);
});

test("imported entries start with empty description/topics and a synced tag", () => {
  const library = freshLibrary();

  // The home page carries neither field, so sync cannot invent them — the tag
  // is what lets the user find entries still needing metadata.
  const { added } = library.syncNotebooks([{ url: url(UUID_A), name: "Claude Code Manual" }]);

  assert.equal(added[0].description, "");
  assert.deepEqual(added[0].topics, []);
  assert.ok(added[0].tags?.includes("synced"));
});

test("a scraped summary becomes the description on import", () => {
  const library = freshLibrary();

  const { added } = library.syncNotebooks([
    {
      url: url(UUID_A),
      name: "Claude Code Manual",
      description: "The provided sources offer a comprehensive guide to Claude Code.",
      sourceTitles: ["Agent SDK overview", "CLI reference"],
    },
  ]);

  assert.match(added[0].description, /comprehensive guide to Claude Code/);
  // Source titles are document names, NOT topics — they must not leak in.
  assert.deepEqual(added[0].topics, []);
  assert.deepEqual(added[0].sources, ["Agent SDK overview", "CLI reference"]);
});

test("enrichment backfills an entry whose description is empty", () => {
  const library = freshLibrary();
  library.syncNotebooks([{ url: url(UUID_A), name: "Claude Code Manual" }]);

  const result = library.syncNotebooks([
    { url: url(UUID_A), name: "Claude Code Manual", description: "Generated summary." },
  ]);

  assert.equal(result.enriched.length, 1);
  assert.equal(result.added.length, 0);
  assert.equal(library.listNotebooks()[0].description, "Generated summary.");
});

test("enrichment never overwrites a description the user wrote", () => {
  const library = freshLibrary();
  const { added } = library.syncNotebooks([{ url: url(UUID_A), name: "Claude Code Manual" }]);
  library.updateNotebook({ id: added[0].id, description: "My own careful wording" });

  const result = library.syncNotebooks([
    { url: url(UUID_A), name: "Claude Code Manual", description: "Google's generated summary." },
  ]);

  assert.equal(result.enriched.length, 0);
  assert.equal(library.listNotebooks()[0].description, "My own careful wording");
});

test("an empty notebook yields no description and stays importable", () => {
  const library = freshLibrary();

  // A notebook with no sources has no summary to scrape — normal, not a
  // failure. It must still be registered so the user can add sources to it.
  const { added } = library.syncNotebooks([
    { url: url(UUID_A), name: "Untitled notebook", description: "", sourceTitles: [] },
  ]);

  assert.equal(added.length, 1);
  assert.equal(added[0].description, "");
  assert.equal(added[0].sources, undefined);
});

test("extractNotebookUuid accepts real notebook URLs and rejects the rest", () => {
  assert.equal(extractNotebookUuid(url(UUID_A)), UUID_A);
  assert.equal(extractNotebookUuid(url(UUID_A.toUpperCase())), UUID_A);
  assert.equal(extractNotebookUuid(`${url(UUID_A)}?authuser=1`), UUID_A);
  assert.equal(extractNotebookUuid("https://notebook.google.com/"), null);
  assert.equal(extractNotebookUuid("https://notebook.google.com/notebook/not-a-uuid"), null);
});
