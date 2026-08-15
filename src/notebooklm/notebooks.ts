/**
 * Notebook discovery
 *
 * Scrapes the NotebookLM home page for the notebooks the signed-in account
 * owns, so the local library can be populated without the user copying share
 * links by hand.
 *
 * Two things make this less trivial than "grab every /notebook/ link":
 *
 *  1. The home page also renders Google's "Featured notebooks" carousel —
 *     ~10 demo notebooks (Jane Austen, OpenStax Biology, …) that belong to
 *     nobody. Only links inside `.my-projects-container` are the user's.
 *  2. The card anchor is EMPTY. Names live in a separate element referenced by
 *     `aria-labelledby`, so reading `a.textContent` yields blanks.
 *
 * Layout verified 2026-08. Selectors live in `selectors.ts`.
 */

import type { Page } from "patchright";
import { Selectors } from "./selectors.js";
import { log } from "../utils/logger.js";

/** Where a scraped link was found on the home page. */
export type NotebookOrigin = "own" | "featured" | "unknown";

export interface DiscoveredNotebook {
  /** NotebookLM notebook uuid. */
  id: string;
  /** Absolute notebook URL. */
  url: string;
  /** Card title. May be "Untitled notebook" — Google's own default. */
  name: string;
  origin: NotebookOrigin;
  /** Raw card subtitle, e.g. "Dec 3, 2025 · 40 sources". Empty if absent. */
  subtitle: string;
  /** Parsed out of `subtitle` when present. */
  sourceCount: number | null;
}

/**
 * Metadata scraped from inside a single notebook, to fill in what the home
 * page cannot supply.
 */
export interface NotebookDetails {
  /**
   * NotebookLM's generated overview of the notebook. Empty when the notebook
   * has no sources, or when the summary has not been generated yet — both are
   * normal states, not failures.
   */
  summary: string;
  /** Titles of the notebook's sources, in panel order. */
  sourceTitles: string[];
  /** True when the notebook has no sources at all — nothing to describe. */
  isEmpty: boolean;
}

export interface DiscoverNotebooksResult {
  /** Notebooks the account owns — the only ones worth importing. */
  own: DiscoveredNotebook[];
  /** Google's featured carousel, returned for diagnostics only. */
  featured: DiscoveredNotebook[];
}

/**
 * How long to wait for the notebook grid to render. The list arrives via an
 * RPC after first paint, so a `domcontentloaded` navigation is not enough.
 */
const GRID_TIMEOUT_MS = 15000;

/**
 * How long to wait for a notebook's own page to render its summary/source
 * panel. Generous because this runs once per notebook during a sync.
 */
const DETAIL_TIMEOUT_MS = 20000;

/** Longest `description` written from a scraped summary. */
const MAX_DESCRIPTION_LENGTH = 1200;

/**
 * Strip the trailing emoji the card appends via a second aria-labelledby
 * token ("My Notebook 📔"). Keeps intentional inline emoji; only trims a
 * dangling one at the very end, which is where the emoji element lands.
 */
function trimTrailingEmoji(name: string): string {
  return name.replace(/\s+\p{Extended_Pictographic}(\p{Emoji_Modifier}|️)*$/u, "").trim();
}

/**
 * Parse "Dec 3, 2025 · 40 sources" -> 40. Returns null when the card omits it
 * (which happens while a notebook is still being created).
 */
function parseSourceCount(subtitle: string): number | null {
  const match = subtitle.match(/(\d+)\s+sources?/i);
  return match ? Number(match[1]) : null;
}

/**
 * Scrape the home page. The page must already be ON the home page and
 * authenticated — callers are responsible for navigation and auth.
 */
export async function discoverNotebooks(page: Page): Promise<DiscoverNotebooksResult> {
  const home = Selectors.notebooks.home;

  // Wait for the grid rather than a fixed sleep. A brand-new account has no
  // cards at all, so a timeout here is not an error — it just means "none".
  try {
    await page.waitForSelector(home.ownContainer, {
      timeout: GRID_TIMEOUT_MS,
      state: "attached",
    });
  } catch {
    log.warning(
      `  ⚠️  "${home.ownContainer}" never appeared within ${GRID_TIMEOUT_MS}ms — ` +
        `treating as an empty library (or the home layout changed)`
    );
  }

  const raw = await page.evaluate(
    ({
      ownContainer,
      featuredGrid,
      notebookLink,
    }: {
      ownContainer: string;
      featuredGrid: string;
      notebookLink: string;
    }) => {
      const textOf = (id: string) => document.getElementById(id)?.textContent?.trim() || "";
      const out: {
        id: string;
        url: string;
        name: string;
        origin: string;
        subtitle: string;
      }[] = [];

      for (const anchor of Array.from(document.querySelectorAll(notebookLink))) {
        const href = (anchor as HTMLAnchorElement).href;
        const match = href.match(/\/notebook\/([0-9a-f-]{36})/i);
        if (!match) continue;
        const id = match[1].toLowerCase();

        // The anchor has no text of its own; follow aria-labelledby, and fall
        // back to the `project-<uuid>-title` id convention.
        const labelledBy = (anchor.getAttribute("aria-labelledby") || "")
          .split(/\s+/)
          .filter(Boolean);
        const name =
          labelledBy.map(textOf).filter(Boolean).join(" ").trim() || textOf(`project-${id}-title`);

        out.push({
          id,
          url: href,
          name,
          origin: anchor.closest(ownContainer)
            ? "own"
            : anchor.closest(featuredGrid)
              ? "featured"
              : "unknown",
          subtitle: textOf(`project-${id}-subtitle`).replace(/\s+/g, " ").trim(),
        });
      }
      return out;
    },
    {
      ownContainer: home.ownContainer,
      featuredGrid: home.featuredGrid,
      notebookLink: home.notebookLink,
    }
  );

  // De-duplicate by uuid; a card can expose more than one link to itself.
  const byId = new Map<string, DiscoveredNotebook>();
  for (const entry of raw) {
    if (byId.has(entry.id)) continue;
    byId.set(entry.id, {
      id: entry.id,
      url: entry.url,
      name: trimTrailingEmoji(entry.name),
      origin: entry.origin as NotebookOrigin,
      subtitle: entry.subtitle,
      sourceCount: parseSourceCount(entry.subtitle),
    });
  }

  const all = [...byId.values()];
  const own = all.filter((n) => n.origin === "own");
  const featured = all.filter((n) => n.origin === "featured");
  const unknown = all.filter((n) => n.origin === "unknown");

  log.info(
    `  🔍 Discovered ${all.length} notebook link(s): ` +
      `${own.length} own, ${featured.length} featured, ${unknown.length} unclassified`
  );

  // Unclassified links mean the layout moved and the own/featured split can no
  // longer be trusted. Excluding them is the safe failure: a missing notebook
  // is recoverable with add_notebook, an imported Google demo is noise the
  // user has to clean up.
  if (unknown.length > 0) {
    log.warning(
      `  ⚠️  ${unknown.length} link(s) sat in neither "${home.ownContainer}" nor ` +
        `"${home.featuredGrid}" and were skipped — the home layout may have changed`
    );
  }

  return { own, featured };
}

/**
 * Read a single notebook's page for the metadata the home page lacks.
 *
 * The page must already be ON that notebook. Costs no query against the free
 * tier — only `ask_question` spends one, which is why enrichment reads the
 * page rather than asking the notebook to describe itself.
 *
 * Never throws for an empty or still-generating notebook: both come back as
 * empty strings/arrays, which is a legitimate result rather than a failure.
 */
export async function scrapeNotebookDetails(page: Page): Promise<NotebookDetails> {
  const detail = Selectors.notebooks.notebookPage;

  // Race the source panel against the empty-notebook panel: whichever renders
  // first tells us which kind of notebook this is. Waiting only on the source
  // rows would burn the full timeout on every empty notebook — measured at 29s
  // versus ~3s for a populated one.
  await page
    .waitForSelector(`${detail.sourceButton}, ${detail.zeroState}`, {
      timeout: DETAIL_TIMEOUT_MS,
      state: "attached",
    })
    .catch(() => {
      log.info("  ℹ️  Neither source rows nor the empty-state panel rendered");
    });

  const isZeroState = (await page.$(detail.zeroState)) !== null;

  if (isZeroState) {
    // No sources means no summary will ever appear; skip that wait entirely.
    log.info("  ℹ️  Notebook is empty — nothing to enrich");
    return { summary: "", sourceTitles: [], isEmpty: true };
  }

  // The summary is generated after the sources load, so give it its own
  // (shorter) wait rather than assuming it is present once sources are.
  await page.waitForSelector(detail.summary, { timeout: 8000, state: "attached" }).catch(() => {
    log.info("  ℹ️  No generated summary on this notebook");
  });

  const result = await page.evaluate(
    ({ summary, sourceButton }: { summary: string; sourceButton: string }) => {
      const summaryEl = document.querySelector(summary);
      const sourceTitles = Array.from(document.querySelectorAll(sourceButton))
        .map((el) => (el.getAttribute("aria-label") || "").trim())
        .filter(Boolean);

      return {
        summary: (summaryEl?.textContent || "").replace(/\s+/g, " ").trim(),
        // The panel renders each source more than once (row, tooltip host,
        // a11y label), so identical titles collapse to one.
        sourceTitles: [...new Set(sourceTitles)],
      };
    },
    { summary: detail.summary, sourceButton: detail.sourceButton }
  );

  const details: NotebookDetails = {
    summary: result.summary.slice(0, MAX_DESCRIPTION_LENGTH),
    sourceTitles: result.sourceTitles,
    isEmpty: result.sourceTitles.length === 0 && result.summary === "",
  };

  log.info(
    `  📄 Details: ${details.sourceTitles.length} source(s), ` +
      `summary ${details.summary ? `${details.summary.length} chars` : "absent"}`
  );

  return details;
}
