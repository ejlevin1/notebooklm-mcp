/**
 * Probe: what would `sync_notebooks` actually see?
 *
 * Opens the NotebookLM home page in the SAME persistent Chrome profile the MCP
 * server uses, then tries every plausible way of discovering the signed-in
 * user's notebooks. Nothing is written to library.json — this only reports what
 * a real sync tool would have to work with, plus the artifacts needed to fix
 * the selectors when the page layout changes.
 *
 * Usage:
 *   npx tsx scripts/probe-notebook-sync.ts              # headless
 *   npx tsx scripts/probe-notebook-sync.ts --headed     # watch it happen
 *   npx tsx scripts/probe-notebook-sync.ts --headed --wait 60
 *
 * Flags:
 *   --headed        show the browser window (needed if a login is required)
 *   --wait <sec>    extra settle time after load, for slow/lazy-rendered grids
 *   --out <dir>     artifact directory (default: ./.probe-out)
 *   --keep-open     leave the browser running after the probe (with --headed)
 */

import fs from "fs";
import path from "path";
import type { BrowserContext, Page } from "patchright";
import { AuthManager } from "../src/auth/auth-manager.js";
import { SharedContextManager } from "../src/session/shared-context-manager.js";
import { Selectors } from "../src/notebooklm/selectors.js";
import { CONFIG, isNotebookLmUrl } from "../src/config.js";

const HOME_URL = "https://notebook.google.com/";
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

interface Candidate {
  id: string;
  url: string;
  name: string;
  /**
   * "own" = under the "Recent notebooks" grid (`.my-projects-container`),
   * "featured" = Google's promo carousel, "unknown" = strategy could not tell.
   * A sync tool that ignores this imports ~11 Google demo notebooks.
   */
  origin?: "own" | "featured" | "unknown";
  /** Card subtitle, e.g. "Dec 3, 2025 · 40 sources". Free metadata. */
  subtitle?: string;
}

interface StrategyResult {
  strategy: string;
  found: Candidate[];
  note?: string;
}

// ---------------------------------------------------------------- args

function parseArgs(argv: string[]) {
  const has = (f: string) => argv.includes(f);
  const val = (f: string, fallback: string) => {
    const i = argv.indexOf(f);
    return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  return {
    headed: has("--headed"),
    waitSec: Number(val("--wait", "0")),
    outDir: path.resolve(val("--out", ".probe-out")),
    keepOpen: has("--keep-open"),
  };
}

// ---------------------------------------------------------------- helpers

function say(msg: string): void {
  process.stdout.write(`${msg}\n`);
}

function dedupe(candidates: Candidate[]): Candidate[] {
  const byId = new Map<string, Candidate>();
  for (const c of candidates) {
    const existing = byId.get(c.id);
    // Prefer the variant that actually carries a name.
    if (!existing || (!existing.name && c.name)) byId.set(c.id, c);
  }
  return [...byId.values()];
}

function notebookUrl(id: string): string {
  return `https://notebook.google.com/notebook/${id}`;
}

// ------------------------------------------------------- strategy: anchors

/**
 * Anchor scrape, the real markup as of 2026-08:
 *
 *   <div class="my-projects-container">          <- user's own notebooks
 *     <project-button><mat-card>
 *       <a role="link" href="/notebook/<uuid>"
 *          aria-labelledby="project-<uuid>-title project-<uuid>-emoji"></a>
 *       <span id="project-<uuid>-title">Name</span>
 *       <div id="project-<uuid>-subtitle">Dec 3, 2025 · 40 sources</div>
 *
 * The anchor itself is EMPTY — no text, no aria-label. The name only comes
 * back by following aria-labelledby (or by id convention). Any sync that reads
 * `a.textContent` gets 15 blank names.
 */
async function viaAnchors(page: Page): Promise<StrategyResult> {
  const found = await page.evaluate(() => {
    const text = (id: string) => document.getElementById(id)?.textContent?.trim() || "";
    const out: {
      id: string;
      url: string;
      name: string;
      origin: "own" | "featured" | "unknown";
      subtitle: string;
    }[] = [];

    for (const a of Array.from(document.querySelectorAll("a[href*='/notebook/']"))) {
      const href = (a as HTMLAnchorElement).href;
      const m = href.match(/\/notebook\/([0-9a-f-]{36})/i);
      if (!m) continue;
      const id = m[1];

      // Follow aria-labelledby; fall back to the id naming convention.
      const labelledBy = (a.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
      const name =
        labelledBy.map(text).filter(Boolean).join(" ").trim() || text(`project-${id}-title`);

      out.push({
        id,
        url: href,
        name: name.slice(0, 120),
        origin: a.closest(".my-projects-container")
          ? "own"
          : a.closest(".single-row-layout")
            ? "featured"
            : "unknown",
        subtitle: text(`project-${id}-subtitle`).replace(/\s+/g, " ").slice(0, 80),
      });
    }
    return out;
  });
  return { strategy: "anchors + aria-labelledby: a[href*='/notebook/']", found };
}

// -------------------------------------------------- strategy: project cards

/**
 * The `Selectors.notebooks.projectCard` already in the repo, run as-is, next to
 * the corrected form. The shipped one says `button[aria-labelledby*="project-"]`
 * but the card's labelled element is an `<a role="link">`, so it matches zero
 * nodes on the live page. Reporting both proves the selector is stale rather
 * than leaving it to look like an auth problem.
 */
async function viaProjectCards(page: Page): Promise<StrategyResult> {
  const shipped = Selectors.notebooks.projectCard;
  const corrected = '[aria-labelledby*="project-"]';

  const counts = await page.evaluate(
    ([a, b]: string[]) => ({
      shipped: document.querySelectorAll(a).length,
      corrected: document.querySelectorAll(b).length,
    }),
    [shipped, corrected]
  );

  const found = await page.evaluate((sel: string) => {
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const out: {
      id: string;
      url: string;
      name: string;
      origin: "own" | "featured" | "unknown";
    }[] = [];
    for (const el of Array.from(document.querySelectorAll(sel))) {
      const labelledBy = el.getAttribute("aria-labelledby") || "";
      const m = labelledBy.match(uuid);
      if (!m) continue;
      out.push({
        id: m[0],
        url: "",
        name: labelledBy
          .split(/\s+/)
          .map((token) => document.getElementById(token)?.textContent?.trim() || "")
          .filter(Boolean)
          .join(" ")
          .slice(0, 120),
        origin: el.closest(".my-projects-container")
          ? "own"
          : el.closest(".single-row-layout")
            ? "featured"
            : "unknown",
      });
    }
    return out;
  }, corrected);

  return {
    strategy: `project cards (corrected): ${corrected}`,
    found: found.map((c) => ({ ...c, url: notebookUrl(c.id) })),
    note:
      `shipped selector \`${shipped}\` matched ${counts.shipped} node(s); ` +
      `corrected selector matched ${counts.corrected}` +
      (counts.shipped === 0
        ? ' — selectors.ts:387 is stale, the card is an <a role="link">, not a <button>'
        : ""),
  };
}

// ------------------------------------------------- strategy: generic roles

/**
 * Layout-agnostic sweep: anything clickable whose attributes carry a uuid.
 * Survives a card-markup rewrite that breaks the two strategies above.
 */
async function viaClickableUuids(page: Page): Promise<StrategyResult> {
  const found = await page.evaluate(() => {
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const out: { id: string; url: string; name: string }[] = [];
    const nodes = document.querySelectorAll(
      "button, [role='button'], [role='listitem'], [role='gridcell'], mat-card"
    );
    for (const el of Array.from(nodes)) {
      const attrs = Array.from(el.attributes)
        .map((a) => a.value)
        .join(" ");
      const m = attrs.match(uuid);
      if (!m) continue;
      out.push({
        id: m[0],
        url: "",
        name: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 120),
      });
    }
    return out;
  });
  return {
    strategy: "clickable elements carrying a uuid attribute",
    found: found.map((c) => ({ ...c, url: notebookUrl(c.id) })),
  };
}

// ------------------------------------------------ strategy: raw html sweep

/**
 * Last resort: regex the rendered HTML. Proves whether the ids are present at
 * all — if this finds nothing, the grid never rendered (or never loaded) and
 * no selector fix will help.
 */
async function viaHtmlSweep(html: string): Promise<StrategyResult> {
  const ids = new Set<string>();
  for (const m of html.matchAll(/\/notebook\/([0-9a-f-]{36})/gi)) ids.add(m[1].toLowerCase());
  return {
    strategy: "raw HTML sweep for /notebook/<uuid>",
    found: [...ids].map((id) => ({
      id,
      url: notebookUrl(id),
      name: "",
      origin: "unknown" as const,
    })),
    note: "ids only — no names, and no way to tell own notebooks from featured ones",
  };
}

// ------------------------------------------------------- network transcript

/**
 * NotebookLM lists projects over a batchexecute RPC. Recording which responses
 * carry notebook uuids tells us whether a sync could skip the DOM entirely and
 * read the RPC — far more stable than scraping.
 */
function recordNetwork(page: Page, sink: { url: string; uuids: number }[]): void {
  page.on("response", (response) => {
    const url = response.url();
    if (!/batchexecute|\/_\/|api/i.test(url)) return;
    void response
      .text()
      .then((body) => {
        const hits = new Set(body.match(UUID_RE) ?? []);
        if (hits.size > 0) sink.push({ url: url.slice(0, 160), uuids: hits.size });
      })
      .catch(() => {
        /* opaque/streamed bodies are expected here */
      });
  });
}

// ---------------------------------------------------------------- main

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(args.outDir, { recursive: true });

  say(`\n=== notebook sync probe ===`);
  say(`profile:   ${CONFIG.chromeProfileDir}`);
  say(`artifacts: ${args.outDir}`);
  say(`headed:    ${args.headed}\n`);

  const authManager = new AuthManager();
  const contextManager = new SharedContextManager(authManager);

  let context: BrowserContext | null = null;
  let page: Page | null = null;
  const networkHits: { url: string; uuids: number }[] = [];

  try {
    // overrideHeadless is inverted: the manager takes "headless", we take "headed"
    context = await contextManager.getOrCreateContext(args.headed ? false : undefined);
    page = await context.newPage();
    recordNetwork(page, networkHits);

    say(`→ navigating to ${HOME_URL}`);
    await page.goto(HOME_URL, { waitUntil: "domcontentloaded", timeout: CONFIG.browserTimeout });

    // Let the grid hydrate. The card list is client-rendered after an RPC.
    await page.waitForTimeout(5000);
    if (args.waitSec > 0) {
      say(`→ extra settle: ${args.waitSec}s`);
      await page.waitForTimeout(args.waitSec * 1000);
    }

    const landedOn = page.url();
    say(`→ landed on ${landedOn}`);

    // Same guard the server uses: /login means "not signed in", even though the
    // host is right.
    if (!isNotebookLmUrl(landedOn)) {
      say(`\n❌ NOT AUTHENTICATED — page is a login/redirect, not the notebook home.`);
      say(`   Run the server's setup_auth (or re-run this with --headed and sign in),`);
      say(`   then probe again.`);
      await page.screenshot({ path: path.join(args.outDir, "login-wall.png"), fullPage: true });
      return 2;
    }

    // tsx/esbuild compiles named arrow functions with a `__name(...)` wrapper.
    // That helper only exists in the Node bundle, not in the page, so any
    // evaluate() callback containing a named function throws
    // "ReferenceError: __name is not defined". Passing the shim as a STRING
    // keeps esbuild from rewriting it. Harmless no-op if already defined.
    await page.evaluate("globalThis.__name = globalThis.__name || ((fn) => fn)");

    const html = await page.content();
    fs.writeFileSync(path.join(args.outDir, "home.html"), html, "utf-8");
    await page.screenshot({ path: path.join(args.outDir, "home.png"), fullPage: true });

    const results: StrategyResult[] = [
      await viaAnchors(page),
      await viaProjectCards(page),
      await viaClickableUuids(page),
      await viaHtmlSweep(html),
    ];

    say(`\n--- strategy results ---`);
    for (const r of results) {
      const unique = dedupe(r.found);
      const own = unique.filter((c) => c.origin === "own").length;
      say(`  ${unique.length.toString().padStart(3)} total / ${own} own   ${r.strategy}`);
      if (r.note) say(`       note: ${r.note}`);
      for (const c of unique.slice(0, 5)) {
        say(`       · [${c.origin ?? "unknown"}] ${c.id.slice(0, 8)}  ${c.name || "(no name)"}`);
      }
      if (unique.length > 5) say(`       … ${unique.length - 5} more`);
    }

    const merged = dedupe(results.flatMap((r) => r.found));
    const own = merged.filter((c) => c.origin === "own");
    const featured = merged.filter((c) => c.origin === "featured");

    say(`\n--- network transcript ---`);
    if (networkHits.length === 0) {
      say(`  (no RPC response carried a uuid — DOM scraping is the only path)`);
    } else {
      for (const hit of networkHits.slice(0, 8)) {
        say(`  ${hit.uuids.toString().padStart(3)} uuids  ${hit.url}`);
      }
    }

    // What a real sync_notebooks would hand to library.addNotebook(). Only the
    // "own" set — importing the featured carousel would pollute the library
    // with Google's demo notebooks. `description`/`topics` are not on the page
    // at all, so a sync either leaves them blank or has the calling LLM fill
    // them in; that is the design question this probe exists to answer.
    const proposed = own.map((c) => ({
      url: c.url,
      name: c.name || `Notebook ${c.id.slice(0, 8)}`,
      description: "",
      topics: [] as string[],
      _scraped_subtitle: c.subtitle || "",
    }));
    const outFile = path.join(args.outDir, "proposed-library-entries.json");
    fs.writeFileSync(outFile, JSON.stringify(proposed, null, 2), "utf-8");
    fs.writeFileSync(
      path.join(args.outDir, "all-candidates.json"),
      JSON.stringify(merged, null, 2),
      "utf-8"
    );

    say(`\n--- own notebooks (what a sync should import) ---`);
    for (const c of own) {
      say(`  ${c.name || "(untitled)"}`);
      say(`      ${c.url}${c.subtitle ? `   [${c.subtitle}]` : ""}`);
    }

    say(`\n--- verdict ---`);
    say(`  ${merged.length} notebook link(s) on the page`);
    say(`  ${own.length} own · ${featured.length} Google "Featured notebooks" (must be excluded)`);
    say(`  proposed entries → ${outFile}`);
    say(`  screenshot       → ${path.join(args.outDir, "home.png")}`);
    say(`  html dump        → ${path.join(args.outDir, "home.html")}`);
    if (merged.length === 0) {
      say(`\n  Zero found while authenticated. Check home.png: either the account`);
      say(`  genuinely has no notebooks, or the grid had not rendered — retry with`);
      say(`  --wait 15.`);
    } else if (own.length === 0) {
      say(`\n  Links found but none inside .my-projects-container — the "Recent`);
      say(`  notebooks" section did not render, or its container class changed.`);
    }

    if (args.keepOpen && args.headed) {
      say(`\n(--keep-open) browser left running. Ctrl-C when done.`);
      await new Promise(() => {});
    }

    return own.length > 0 ? 0 : 1;
  } catch (error) {
    say(`\n❌ probe failed: ${error instanceof Error ? error.stack : String(error)}`);
    if (page) {
      await page
        .screenshot({ path: path.join(args.outDir, "failure.png"), fullPage: true })
        .catch(() => {});
    }
    return 3;
  } finally {
    if (!args.keepOpen) {
      await page?.close().catch(() => {});
      await context?.close().catch(() => {});
    }
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    say(`fatal: ${error}`);
    process.exit(3);
  });
