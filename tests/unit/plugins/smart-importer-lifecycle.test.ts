/**
 * @vitest-environment node
 * @file tests/unit/plugins/smart-importer-lifecycle.test.ts
 * @description Import lifecycle: duplicate-free replace, workflow state
 * preservation, retention sweep, translation enrolment, and collection-cache
 * invalidation.
 *
 * The importer writes through the raw CRUD adapter, so these tests exercise the
 * lifecycle against an in-memory adapter with the same envelope shape every real
 * adapter returns (`{ success, data }`).
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  DEFAULT_IMPORT_RETENTION_DAYS,
  extractEntryTranslations,
  parseArtifactTimestamp,
  preserveImportedLifecycleState,
  resolveRetentionDays,
  sweepImportArtifacts,
  writeImportedEntry,
  writeImportedTranslations,
  type WorkflowEnrolFn,
} from "@plugins/smart-importer/import-lifecycle";
import type { SNCEntry, SNCEnvelope } from "@plugins/smart-importer/types";
import { createMockDB } from "./helpers/smart-importer-mock-db";

// ============================================================================
// Fixtures
// ============================================================================

function makeEntry(externalId: string, overrides: Partial<SNCEntry> = {}): SNCEntry {
  return {
    externalId,
    title: `Title ${externalId}`,
    slug: `slug-${externalId}`,
    status: "draft",
    content: `<p>Body ${externalId}</p>`,
    taxonomies: { vocabularies: [], terms: {} },
    rawCustomFields: {},
    assetsToMirror: [],
    ...overrides,
  };
}

function makeEnvelope(entries: SNCEntry[], transactionToken = "txn_lifecycle_1"): SNCEnvelope {
  return { sourcePlatform: "wordpress", version: "1.0", transactionToken, entries };
}

/** Records every enrolment, standing in for the workflow service. */
function createEnrolRecorder() {
  const calls: Array<{ entryId: string; collectionId: string; tenantId?: string | null }> = [];
  const enrol: WorkflowEnrolFn = async (entryId, collectionId, tenantId) => {
    calls.push({ entryId, collectionId, tenantId });
    return { entryId, collectionId, currentState: "draft" };
  };
  return { enrol, calls };
}

// ============================================================================
// Replace flow — duplicate-free re-import
// ============================================================================

describe("import lifecycle — duplicate-free re-import", () => {
  let db: ReturnType<typeof createMockDB>;

  beforeEach(() => {
    db = createMockDB();
  });

  it("re-importing the same export updates rows instead of appending duplicates", async () => {
    const { executeUCPIngestion } = await import("@plugins/smart-importer/index.server");

    // 12 entries crosses the bulk-insert threshold, i.e. the path that used to
    // append a second copy of every row on re-import.
    const entries = Array.from({ length: 12 }, (_, i) => makeEntry(`wp-${i}`));
    const enrol = createEnrolRecorder().enrol;

    const first = await executeUCPIngestion(
      db as never,
      makeEnvelope(entries, "txn_first"),
      [],
      "posts",
      {
        importMedia: false,
        overwrite: false,
        batchSize: 100,
        enrol,
      },
    );
    expect(first.imported).toBe(12);

    const idsAfterFirst = new Map(
      db.rows("posts").map((row) => [row._externalId, row._id] as const),
    );
    expect(idsAfterFirst.size).toBe(12);

    const second = await executeUCPIngestion(
      db as never,
      makeEnvelope(entries, "txn_second"),
      [],
      "posts",
      { importMedia: false, overwrite: false, batchSize: 100, enrol },
    );

    expect(second.imported).toBe(12);
    expect(db.rows("posts")).toHaveLength(12);
    for (const row of db.rows("posts")) {
      expect(idsAfterFirst.get(row._externalId)).toBe(row._id);
    }
  });

  it("keeps one row per external id across three consecutive imports", async () => {
    const entry = makeEntry("wp-stable");
    const actions: Array<"inserted" | "updated"> = [];
    for (const token of ["t1", "t2", "t3"]) {
      const result = await writeImportedEntry(
        db,
        "posts",
        entry,
        {
          title: `Title ${token}`,
          _externalId: entry.externalId,
          _transactionToken: token,
          status: "draft",
        },
        { transactionToken: token },
      );
      actions.push(result.action);
    }
    expect(actions).toEqual(["inserted", "updated", "updated"]);
    expect(db.rows("posts")).toHaveLength(1);
    expect(db.rows("posts")[0].title).toBe("Title t3");
    expect(db.rows("posts")[0]._lastImportToken).toBe("t3");
  });

  it("re-running the public import entry point updates the same rows", async () => {
    const { runMigrationImport } = await import("@plugins/smart-importer/import-runner");

    const csv = [
      "title,slug,content,external_id",
      "First Post,first-post,<p>One</p>,csv-1",
      "Second Post,second-post,<p>Two</p>,csv-2",
    ].join("\n");

    const params = {
      dbAdapter: db,
      fileText: csv,
      format: "csv",
      targetCollection: "posts",
      licenseTier: "free" as const,
    };

    const first = await runMigrationImport(params);
    expect(first.imported).toBe(2);
    const ids = new Map(db.rows("posts").map((row) => [row._externalId, row._id] as const));
    expect(ids.size).toBe(2);

    const second = await runMigrationImport(params);
    expect(second.imported).toBe(2);
    expect(db.rows("posts")).toHaveLength(2);
    for (const row of db.rows("posts")) {
      expect(ids.get(row._externalId)).toBe(row._id);
    }
  });
});

// ============================================================================
// Replace flow — workflow state preserved
// ============================================================================

describe("import lifecycle — workflow state survives a replace", () => {
  let db: ReturnType<typeof createMockDB>;

  beforeEach(() => {
    db = createMockDB();
  });

  it("re-import does not demote a published entry", async () => {
    const { executeUCPIngestion } = await import("@plugins/smart-importer/index.server");

    await db.crud.insert("posts", {
      _id: "row-published",
      _externalId: "wp-1",
      title: "Old title",
      slug: "slug-wp-1",
      status: "published",
      publishedAt: "2026-01-05T10:00:00.000Z",
      _workflowState: "approved",
      _transactionToken: "txn_original",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    await executeUCPIngestion(
      db as never,
      makeEnvelope([makeEntry("wp-1", { title: "New title" })], "txn_reimport"),
      [],
      "posts",
      { importMedia: false, overwrite: false, batchSize: 100, enrol: createEnrolRecorder().enrol },
    );

    const row = db.rows("posts")[0];
    expect(db.rows("posts")).toHaveLength(1);
    expect(row._id).toBe("row-published");
    expect(row.title).toBe("New title");
    expect(row.status).toBe("published");
    expect(row.publishedAt).toBe("2026-01-05T10:00:00.000Z");
    expect(row._workflowState).toBe("approved");
    // Original provenance kept, so a rollback of the re-import cannot delete
    // content that predated it.
    expect(row._transactionToken).toBe("txn_original");
    expect(row._lastImportToken).toBe("txn_reimport");
    expect(row.createdAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("upgrades a relation stub in place, keeping the id relations point at", async () => {
    await db.crud.insert("posts", {
      _id: "stub-id",
      _externalId: "wp-stub",
      title: "Placeholder Stub [ID: wp-stub]",
      slug: "stub-wp-stub",
      status: "draft",
      _isStub: true,
      _transactionToken: "txn_stub",
    });

    const result = await writeImportedEntry(
      db,
      "posts",
      makeEntry("wp-stub"),
      { title: "Real document", _externalId: "wp-stub", status: "draft", _isStub: true },
      { enrol: createEnrolRecorder().enrol },
    );

    expect(result.action).toBe("updated");
    expect(result.id).toBe("stub-id");
    const row = db.rows("posts")[0];
    expect(row._isStub).toBe(false);
    expect(row.title).toBe("Real document");
  });

  it("preserves only workflow-owned fields the existing row actually has", () => {
    const { payload, preservedFields } = preserveImportedLifecycleState(
      { _id: "a", status: "published" },
      { status: "draft", publishedAt: "2026-02-01T00:00:00.000Z", title: "T" },
    );
    expect(payload.status).toBe("published");
    // No invented publish timestamp on a row that was never published.
    expect("publishedAt" in payload).toBe(false);
    expect(preservedFields).toContain("status");
  });
});

// ============================================================================
// Workflow enrolment — content and translation writes
// ============================================================================

describe("import lifecycle — workflow enrolment", () => {
  let db: ReturnType<typeof createMockDB>;

  beforeEach(() => {
    db = createMockDB();
  });

  it("enrols every imported row, like a normal create", async () => {
    const { executeUCPIngestion } = await import("@plugins/smart-importer/index.server");
    const { enrol, calls } = createEnrolRecorder();

    await executeUCPIngestion(
      db as never,
      makeEnvelope([makeEntry("wp-a"), makeEntry("wp-b")], "txn_enrol"),
      [],
      "posts",
      { importMedia: false, overwrite: false, batchSize: 100, enrol, tenantId: "tenant-1" },
    );

    const rowIds = db.rows("posts").map((row) => row._id);
    expect(calls.map((call) => call.entryId).sort()).toEqual(rowIds.sort());
    expect(calls.every((call) => call.collectionId === "posts")).toBe(true);
    expect(calls.every((call) => call.tenantId === "tenant-1")).toBe(true);
  });

  it("writes translation rows from the import path and enrols each of them", async () => {
    const { executeUCPIngestion } = await import("@plugins/smart-importer/index.server");
    const { enrol, calls } = createEnrolRecorder();

    const entry = makeEntry("wp-i18n", {
      languageCode: "en",
      rawCustomFields: {
        _translations: {
          de: { title: "Hallo Welt", content: "<p>Hallo</p>", slug: "hallo-welt" },
          fr: "Bonjour le monde",
          en: "Hello (source locale, must be skipped)",
        },
      },
    });

    await executeUCPIngestion(db as never, makeEnvelope([entry], "txn_i18n"), [], "posts", {
      importMedia: false,
      overwrite: false,
      batchSize: 100,
      enrol,
    });

    const rows = db.rows("posts");
    const translations = rows.filter((row) => row._translationOf === "wp-i18n");
    expect(translations).toHaveLength(2);
    expect(translations.map((row) => row._locale).sort()).toEqual(["de", "fr"]);
    expect(translations.find((row) => row._locale === "de")?.title).toBe("Hallo Welt");
    expect(translations.find((row) => row._locale === "fr")?.title).toBe("Bonjour le monde");

    // Enrolment covers the translation rows too — the gap this card closes.
    const enrolledIds = new Set(calls.map((call) => call.entryId));
    for (const translation of translations) {
      expect(enrolledIds.has(translation._id)).toBe(true);
    }

    // Re-import replaces the translation rows instead of duplicating them.
    await executeUCPIngestion(db as never, makeEnvelope([entry], "txn_i18n_2"), [], "posts", {
      importMedia: false,
      overwrite: false,
      batchSize: 100,
      enrol,
    });
    expect(db.rows("posts").filter((row) => row._translationOf === "wp-i18n")).toHaveLength(2);
  });

  it("extracts only non-source locales from a localized entry", () => {
    expect(
      extractEntryTranslations({
        languageCode: "de",
        rawCustomFields: { _translations: { de: "Hallo", en: "Hello", it: { title: "Ciao" } } },
      }),
    ).toEqual([
      { locale: "en", title: "Hello" },
      { locale: "it", title: "Ciao" },
    ]);
    expect(extractEntryTranslations({ rawCustomFields: {} })).toEqual([]);
  });

  it("a workflow service failure never fails the import", async () => {
    const result = await writeImportedEntry(
      db,
      "posts",
      makeEntry("wp-x"),
      {
        title: "X",
        _externalId: "wp-x",
      },
      {
        enrol: async () => {
          throw new Error("workflow tables missing");
        },
      },
    );

    expect(result.action).toBe("inserted");
    expect(result.enrolled).toBe(false);
    expect(db.rows("posts")).toHaveLength(1);
  });

  it("enrols again on replace to repair rows created un-enrolled", async () => {
    const { enrol, calls } = createEnrolRecorder();
    const entry = makeEntry("wp-repair");
    await writeImportedEntry(db, "posts", entry, { _externalId: "wp-repair", title: "one" });
    const before = calls.length;

    await writeImportedEntry(
      db,
      "posts",
      entry,
      { _externalId: "wp-repair", title: "two" },
      { enrol },
    );
    expect(calls.length).toBe(before + 1);
  });
});

// ============================================================================
// Retention sweep
// ============================================================================

describe("import lifecycle — retention sweep", () => {
  const NOW = Date.parse("2026-12-01T12:00:00.000Z");
  const daysAgo = (days: number) => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();

  let db: ReturnType<typeof createMockDB>;

  beforeEach(async () => {
    db = createMockDB();
    await db.crud.insert("plugin_importer_ledger", {
      _id: "ledger-old",
      transactionToken: "txn_old",
      timestamp: daysAgo(45),
    });
    await db.crud.insert("plugin_importer_ledger", {
      _id: "ledger-fresh",
      transactionToken: "txn_fresh",
      timestamp: daysAgo(2),
    });
    await db.crud.insert("plugin_importer_dlq", {
      _id: "dlq-old",
      transactionToken: "txn_old",
      timestamp: daysAgo(31),
    });
    await db.crud.insert("plugin_importer_dlq", {
      _id: "dlq-undated",
      transactionToken: "txn_unknown",
    });
  });

  it("defaults to a dry run and deletes nothing", async () => {
    const report = await sweepImportArtifacts(db, { now: NOW });

    expect(report.dryRun).toBe(true);
    expect(report.olderThanDays).toBe(DEFAULT_IMPORT_RETENTION_DAYS);
    expect(report.swept["plugin_importer_ledger"]).toBe(1);
    expect(report.swept["plugin_importer_dlq"]).toBe(1);
    expect(report.matched).toBe(2);
    expect(report.deleted).toBe(0);
    expect(db.rows("plugin_importer_ledger")).toHaveLength(2);
    expect(db.rows("plugin_importer_dlq")).toHaveLength(2);
  });

  it("deletes only rows past the window on a real run, never an undated row", async () => {
    const report = await sweepImportArtifacts(db, { now: NOW, dryRun: false });

    expect(report.deleted).toBe(2);
    expect(db.rows("plugin_importer_ledger").map((row) => row._id)).toEqual(["ledger-fresh"]);
    // Undated rows are kept: their age is not proven.
    expect(db.rows("plugin_importer_dlq").map((row) => row._id)).toEqual(["dlq-undated"]);
  });

  it("honours a custom window", async () => {
    const report = await sweepImportArtifacts(db, { now: NOW, olderThanDays: 60, dryRun: false });

    expect(report.olderThanDays).toBe(60);
    expect(report.matched).toBe(0);
    expect(db.rows("plugin_importer_ledger")).toHaveLength(2);
  });

  it("reports an unreadable collection instead of aborting the sweep", async () => {
    const faulty = {
      crud: {
        ...db.crud,
        findMany: async (collection: string, query: Record<string, unknown> = {}) => {
          if (collection === "plugin_importer_ledger") throw new Error("no such table");
          return db.crud.findMany(collection, query);
        },
      },
    };

    const report = await sweepImportArtifacts(faulty, { now: NOW, dryRun: false });
    expect(report.errors.some((error) => error.includes("no such table"))).toBe(true);
    expect(report.deleted).toBe(1); // the DLQ row was still swept
  });

  it("resolves the retention window from the explicit value, the env var, then 30", () => {
    expect(resolveRetentionDays(undefined, {})).toBe(DEFAULT_IMPORT_RETENTION_DAYS);
    expect(resolveRetentionDays(undefined, { SMART_IMPORTER_RETENTION_DAYS: "7" })).toBe(7);
    expect(resolveRetentionDays(14, { SMART_IMPORTER_RETENTION_DAYS: "7" })).toBe(14);
    expect(resolveRetentionDays("0", {})).toBe(DEFAULT_IMPORT_RETENTION_DAYS);
    expect(resolveRetentionDays("nonsense", {})).toBe(DEFAULT_IMPORT_RETENTION_DAYS);
  });

  it("parses stored timestamps and refuses to guess", () => {
    expect(parseArtifactTimestamp("2026-01-01T00:00:00.000Z")).toBe(
      Date.parse("2026-01-01T00:00:00.000Z"),
    );
    expect(parseArtifactTimestamp(1767225600000)).toBe(1767225600000);
    expect(parseArtifactTimestamp("1767225600000")).toBe(1767225600000);
    expect(parseArtifactTimestamp(undefined)).toBeNull();
    expect(parseArtifactTimestamp("not a date")).toBeNull();
  });
});

// ============================================================================
// Translation write helper (direct)
// ============================================================================

describe("import lifecycle — translation writes", () => {
  it("keys translation rows on parent + locale so re-import replaces them", async () => {
    const db = createMockDB();
    const { enrol, calls } = createEnrolRecorder();
    const parent = { externalId: "wp-42", title: "Parent", slug: "parent", languageCode: "en" };

    await writeImportedTranslations(db, "posts", parent, [{ locale: "de", title: "Elternteil" }], {
      transactionToken: "txn_t",
      enrol,
    });
    const firstId = db.rows("posts")[0]._id;

    await writeImportedTranslations(
      db,
      "posts",
      parent,
      [{ locale: "de", title: "Elternteil (aktualisiert)" }],
      { transactionToken: "txn_t2", enrol },
    );

    const rows = db.rows("posts");
    expect(rows).toHaveLength(1);
    expect(rows[0]._id).toBe(firstId);
    expect(rows[0].title).toBe("Elternteil (aktualisiert)");
    expect(rows[0]._externalId).toBe("wp-42:de");
    expect(rows[0]._translationOf).toBe("wp-42");
    expect(calls.filter((call) => call.entryId === firstId)).toHaveLength(2);
  });
});

describe("smart-importer-invalidation", () => {
  function makeEntry(externalId: string, title: string): SNCEntry {
    return {
      externalId,
      title,
      slug: externalId,
      status: "draft",
      taxonomies: { vocabularies: [], terms: {} },
      rawCustomFields: {},
      assetsToMirror: [],
    };
  }

  function makeEnvelope(entries: SNCEntry[], token: string): SNCEnvelope {
    return {
      sourcePlatform: "wordpress",
      version: "WXR 1.2",
      transactionToken: token,
      entries,
    };
  }

  async function runIngestion(
    entries: SNCEntry[],
    options: Record<string, unknown>,
    invalidate: (collectionId: string, tenantId: string | null | undefined) => void | Promise<void>,
  ) {
    const { executeUCPIngestion } = await import("@plugins/smart-importer/index.server");
    const db = createMockDB();
    const result = await executeUCPIngestion(
      db,
      makeEnvelope(entries, "txn_invalidate"),
      [],
      "posts",
      {
        importMedia: false,
        overwrite: false,
        batchSize: 100,
        useBulk: true,
        enrol: async () => undefined,
        resolveTargetSchema: () => null,
        invalidateCollectionCache: invalidate,
        ...options,
      },
    );
    return { db, result };
  }

  describe("smart-importer collection-cache invalidation", () => {
    it("invalidates the tenant-scoped cache on the bulk-insert path", async () => {
      const invalidate = vi.fn(
        async (_collectionId: string, _tenantId: string | null | undefined) => undefined,
      );
      const entries = Array.from({ length: 12 }, (_, i) => makeEntry(`wp-${i}`, `Post ${i}`));

      const { result } = await runIngestion(
        entries,
        { replaceExisting: false, tenantId: "t1" },
        invalidate,
      );

      expect(result.success).toBe(true);
      expect(result.imported).toBe(12);
      expect(invalidate).toHaveBeenCalledWith("posts", "t1");
    });

    it("invalidates the tenant-scoped cache on the single-insert path", async () => {
      const invalidate = vi.fn(
        async (_collectionId: string, _tenantId: string | null | undefined) => undefined,
      );
      const entries = [makeEntry("wp-a", "Post A"), makeEntry("wp-b", "Post B")];

      const { result } = await runIngestion(
        entries,
        // replaceExisting (default) forces the per-entry write path.
        { tenantId: "t1" },
        invalidate,
      );

      expect(result.success).toBe(true);
      expect(result.imported).toBe(2);
      expect(invalidate).toHaveBeenCalledWith("posts", "t1");
    });
  });
});
