/**
 * NotebookLM Library Manager
 *
 * Manages a persistent library of NotebookLM notebooks.
 * Allows Claude to autonomously add, remove, and switch between
 * multiple notebooks based on the task at hand.
 */

import fs from "fs";
import path from "path";
import { CONFIG, extractNotebookUuid } from "../config.js";
import { log } from "../utils/logger.js";
import type {
  NotebookEntry,
  Library,
  AddNotebookInput,
  UpdateNotebookInput,
  LibraryStats,
  DiscoveredNotebookInput,
  SyncResult,
} from "./types.js";

export class NotebookLibrary {
  private libraryPath: string;
  private library: Library;

  /**
   * @param libraryPath override the on-disk location. Defaults to
   *   `<dataDir>/library.json`. `env-paths` resolves dataDir to a real user
   *   directory on every platform (and ignores XDG_DATA_HOME on macOS), so
   *   tests MUST pass an explicit path or they will read and write the user's
   *   actual library.
   */
  constructor(libraryPath?: string) {
    this.libraryPath = libraryPath ?? path.join(CONFIG.dataDir, "library.json");
    this.library = this.loadLibrary();

    log.info("📚 NotebookLibrary initialized");
    log.info(`  Library path: ${this.libraryPath}`);
    log.info(`  Notebooks: ${this.library.notebooks.length}`);
    if (this.library.active_notebook_id) {
      log.info(`  Active: ${this.library.active_notebook_id}`);
    }
  }

  /**
   * Load library from disk, or create default if not exists
   */
  private loadLibrary(): Library {
    try {
      if (fs.existsSync(this.libraryPath)) {
        const data = fs.readFileSync(this.libraryPath, "utf-8");
        const library = JSON.parse(data) as Library;
        log.success(`  ✅ Loaded library with ${library.notebooks.length} notebooks`);
        return library;
      }
    } catch (error) {
      log.warning(`  ⚠️  Failed to load library: ${error}`);
    }

    // Create default library with current CONFIG as first entry
    log.info("  🆕 Creating new library...");
    const defaultLibrary = this.createDefaultLibrary();
    this.saveLibrary(defaultLibrary);
    return defaultLibrary;
  }

  /**
   * Create default library from current CONFIG
   */
  private createDefaultLibrary(): Library {
    const hasConfig =
      CONFIG.notebookUrl &&
      CONFIG.notebookDescription &&
      CONFIG.notebookDescription !==
        "General knowledge base - configure NOTEBOOK_DESCRIPTION to help Claude understand what's in this notebook";

    const notebooks: NotebookEntry[] = [];

    if (hasConfig) {
      // Create first entry from CONFIG
      const id = this.generateId(CONFIG.notebookDescription);
      notebooks.push({
        id,
        url: CONFIG.notebookUrl,
        name: CONFIG.notebookDescription.substring(0, 50), // First 50 chars as name
        description: CONFIG.notebookDescription,
        topics: CONFIG.notebookTopics,
        content_types: CONFIG.notebookContentTypes,
        use_cases: CONFIG.notebookUseCases,
        added_at: new Date().toISOString(),
        last_used: new Date().toISOString(),
        use_count: 0,
        tags: [],
      });

      log.success(`  ✅ Created default notebook: ${id}`);
    }

    return {
      notebooks,
      active_notebook_id: notebooks.length > 0 ? notebooks[0].id : null,
      last_modified: new Date().toISOString(),
      version: "1.0.0",
    };
  }

  /**
   * Save library to disk
   */
  private saveLibrary(library: Library): void {
    try {
      library.last_modified = new Date().toISOString();
      const data = JSON.stringify(library, null, 2);
      fs.writeFileSync(this.libraryPath, data, "utf-8");
      this.library = library;
      log.success(`  💾 Library saved (${library.notebooks.length} notebooks)`);
    } catch (error) {
      log.error(`  ❌ Failed to save library: ${error}`);
      throw error;
    }
  }

  /**
   * Generate a unique ID from a string (slug format)
   */
  private generateId(name: string): string {
    return this.generateIdAmong(name, this.library.notebooks);
  }

  /**
   * Slug-generate an id unique within `existing`.
   *
   * Sync needs to mint several ids against a pending list that is not yet
   * saved — checking uniqueness against `this.library` alone would happily
   * hand out the same slug twice in one batch.
   */
  private generateIdAmong(name: string, existing: NotebookEntry[]): string {
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .substring(0, 30) || "notebook";

    // Ensure uniqueness
    let id = base;
    let counter = 1;
    while (existing.some((n) => n.id === id)) {
      id = `${base}-${counter}`;
      counter++;
    }

    return id;
  }

  /**
   * Add a new notebook to the library
   */
  addNotebook(input: AddNotebookInput): NotebookEntry {
    log.info(`📝 Adding notebook: ${input.name}`);

    // Generate ID
    const id = this.generateId(input.name);

    // Create entry
    const notebook: NotebookEntry = {
      id,
      url: input.url,
      name: input.name,
      description: input.description,
      topics: input.topics,
      content_types: input.content_types || ["documentation", "examples"],
      use_cases: input.use_cases || [
        `Learning about ${input.name}`,
        `Implementing features with ${input.name}`,
      ],
      added_at: new Date().toISOString(),
      last_used: new Date().toISOString(),
      use_count: 0,
      tags: input.tags || [],
    };

    // Add to library
    const updated = { ...this.library };
    updated.notebooks.push(notebook);

    // Set as active if it's the first notebook
    if (updated.notebooks.length === 1) {
      updated.active_notebook_id = id;
    }

    this.saveLibrary(updated);
    log.success(`✅ Notebook added: ${id}`);

    return notebook;
  }

  /**
   * List all notebooks in library
   */
  listNotebooks(): NotebookEntry[] {
    return this.library.notebooks;
  }

  /**
   * Get a specific notebook by ID
   */
  getNotebook(id: string): NotebookEntry | null {
    return this.library.notebooks.find((n) => n.id === id) || null;
  }

  /**
   * Find a library entry by the NotebookLM notebook uuid embedded in its URL.
   *
   * Library ids are name-derived slugs, so they cannot be matched against a
   * scraped notebook. The uuid is the only stable identity, and it survives a
   * rename on Google's side or a `?authuser=N` suffix on the URL.
   */
  findByNotebookUuid(uuid: string): NotebookEntry | null {
    const needle = uuid.toLowerCase();
    return this.library.notebooks.find((n) => extractNotebookUuid(n.url) === needle) || null;
  }

  /**
   * Merge scraped notebooks into the library.
   *
   * Additive and non-destructive by design: entries already present are left
   * alone (beyond an optional rename), and notebooks that have disappeared
   * from NotebookLM are NOT removed — a scrape that silently under-reports
   * would otherwise wipe curated `description`/`topics` metadata that cannot
   * be recovered from the page.
   *
   * @param discovered notebooks scraped from the home page
   * @param options.updateNames rename existing entries when the title changed
   */
  syncNotebooks(
    discovered: DiscoveredNotebookInput[],
    options: { updateNames?: boolean } = {}
  ): SyncResult {
    log.info(`🔄 Syncing ${discovered.length} discovered notebook(s) into library...`);

    const added: NotebookEntry[] = [];
    const renamed: { id: string; from: string; to: string }[] = [];
    const enriched: { id: string; name: string }[] = [];
    const unchanged: NotebookEntry[] = [];
    const skipped: { url: string; reason: string }[] = [];

    // Work on a copy so a failed save cannot leave the in-memory library
    // half-updated.
    const updated: Library = {
      ...this.library,
      notebooks: [...this.library.notebooks],
    };

    for (const entry of discovered) {
      const uuid = extractNotebookUuid(entry.url);
      if (!uuid) {
        skipped.push({ url: entry.url, reason: "no notebook uuid in URL" });
        continue;
      }

      const existingIndex = updated.notebooks.findIndex((n) => extractNotebookUuid(n.url) === uuid);

      if (existingIndex !== -1) {
        const existing = updated.notebooks[existingIndex];
        let next = existing;
        let touched = false;

        if (options.updateNames && entry.name && entry.name !== existing.name) {
          next = { ...next, name: entry.name };
          renamed.push({ id: existing.id, from: existing.name, to: entry.name });
          touched = true;
        }

        // Backfill ONLY what is still empty. A description the user wrote
        // beats NotebookLM's generated one, and silently replacing it would
        // discard the better text on every sync.
        if (entry.description && !existing.description) {
          next = { ...next, description: entry.description };
          enriched.push({ id: existing.id, name: next.name });
          touched = true;
        }
        if (entry.sourceTitles?.length && !existing.sources?.length) {
          next = { ...next, sources: entry.sourceTitles };
          touched = true;
        }

        if (touched) {
          updated.notebooks[existingIndex] = next;
        } else {
          unchanged.push(existing);
        }
        continue;
      }

      // New notebook. `description` comes from the notebook's own generated
      // summary when enrichment ran; `topics` never does — a source title is a
      // document name, not a topic — so the caller distils those from
      // `sources` and writes them back with update_notebook.
      const name = entry.name || `Notebook ${uuid.slice(0, 8)}`;
      const id = this.generateIdAmong(name, updated.notebooks);
      const now = new Date().toISOString();
      const notebook: NotebookEntry = {
        id,
        url: entry.url,
        name,
        description: entry.description || "",
        topics: [],
        content_types: [],
        use_cases: [],
        added_at: now,
        last_used: now,
        use_count: 0,
        tags: ["synced"],
        ...(entry.sourceTitles?.length ? { sources: entry.sourceTitles } : {}),
      };

      updated.notebooks.push(notebook);
      added.push(notebook);
    }

    if (updated.notebooks.length > 0 && !updated.active_notebook_id) {
      updated.active_notebook_id = updated.notebooks[0].id;
    }

    if (added.length > 0 || renamed.length > 0 || enriched.length > 0) {
      this.saveLibrary(updated);
    } else {
      log.info("  ℹ️  Nothing to write — library already matches");
    }

    log.success(
      `✅ Sync complete: ${added.length} added, ${renamed.length} renamed, ` +
        `${enriched.length} enriched, ${unchanged.length} unchanged, ` +
        `${skipped.length} skipped`
    );

    return { added, renamed, enriched, unchanged, skipped };
  }

  /**
   * Get the currently active notebook
   */
  getActiveNotebook(): NotebookEntry | null {
    if (!this.library.active_notebook_id) {
      return null;
    }
    return this.getNotebook(this.library.active_notebook_id);
  }

  /**
   * Select a notebook as active
   */
  selectNotebook(id: string): NotebookEntry {
    const notebook = this.getNotebook(id);
    if (!notebook) {
      throw new Error(`Notebook not found: ${id}`);
    }

    log.info(`🎯 Selecting notebook: ${id}`);

    const updated = { ...this.library };
    updated.active_notebook_id = id;

    // Update last_used
    const notebookIndex = updated.notebooks.findIndex((n) => n.id === id);
    updated.notebooks[notebookIndex] = {
      ...notebook,
      last_used: new Date().toISOString(),
    };

    this.saveLibrary(updated);
    log.success(`✅ Active notebook: ${id}`);

    return updated.notebooks[notebookIndex];
  }

  /**
   * Update notebook metadata
   */
  updateNotebook(input: UpdateNotebookInput): NotebookEntry {
    const notebook = this.getNotebook(input.id);
    if (!notebook) {
      throw new Error(`Notebook not found: ${input.id}`);
    }

    log.info(`📝 Updating notebook: ${input.id}`);

    const updated = { ...this.library };
    const index = updated.notebooks.findIndex((n) => n.id === input.id);

    updated.notebooks[index] = {
      ...notebook,
      ...(input.name && { name: input.name }),
      ...(input.description && { description: input.description }),
      ...(input.topics && { topics: input.topics }),
      ...(input.content_types && { content_types: input.content_types }),
      ...(input.use_cases && { use_cases: input.use_cases }),
      ...(input.tags && { tags: input.tags }),
      ...(input.url && { url: input.url }),
    };

    this.saveLibrary(updated);
    log.success(`✅ Notebook updated: ${input.id}`);

    return updated.notebooks[index];
  }

  /**
   * Remove notebook from library
   */
  removeNotebook(id: string): boolean {
    const notebook = this.getNotebook(id);
    if (!notebook) {
      return false;
    }

    log.info(`🗑️  Removing notebook: ${id}`);

    const updated = { ...this.library };
    updated.notebooks = updated.notebooks.filter((n) => n.id !== id);

    // If we removed the active notebook, select another one
    if (updated.active_notebook_id === id) {
      updated.active_notebook_id = updated.notebooks.length > 0 ? updated.notebooks[0].id : null;
    }

    this.saveLibrary(updated);
    log.success(`✅ Notebook removed: ${id}`);

    return true;
  }

  /**
   * Increment use count for a notebook
   */
  incrementUseCount(id: string): NotebookEntry | null {
    const notebookIndex = this.library.notebooks.findIndex((n) => n.id === id);
    if (notebookIndex === -1) {
      return null;
    }

    const notebook = this.library.notebooks[notebookIndex];
    const updated = { ...this.library };
    const updatedNotebook: NotebookEntry = {
      ...notebook,
      use_count: notebook.use_count + 1,
      last_used: new Date().toISOString(),
    };

    updated.notebooks[notebookIndex] = updatedNotebook;
    this.saveLibrary(updated);

    return updatedNotebook;
  }

  /**
   * Get library statistics
   */
  getStats(): LibraryStats {
    const totalQueries = this.library.notebooks.reduce((sum, n) => sum + n.use_count, 0);

    const mostUsed = this.library.notebooks.reduce(
      (max, n) => (n.use_count > (max?.use_count || 0) ? n : max),
      null as NotebookEntry | null
    );

    return {
      total_notebooks: this.library.notebooks.length,
      active_notebook: this.library.active_notebook_id,
      most_used_notebook: mostUsed?.id || null,
      total_queries: totalQueries,
      last_modified: this.library.last_modified,
    };
  }

  /**
   * Search notebooks by query (searches name, description, topics)
   */
  searchNotebooks(query: string): NotebookEntry[] {
    const lowerQuery = query.toLowerCase();
    return this.library.notebooks.filter(
      (n) =>
        n.name.toLowerCase().includes(lowerQuery) ||
        n.description.toLowerCase().includes(lowerQuery) ||
        n.topics.some((t) => t.toLowerCase().includes(lowerQuery)) ||
        n.tags?.some((t) => t.toLowerCase().includes(lowerQuery))
    );
  }
}
