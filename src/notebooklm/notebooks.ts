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
