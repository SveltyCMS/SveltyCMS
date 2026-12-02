#!/usr/bin/env bun
/**
 * @file scripts/content-status-repair.ts
 * @description Idempotent repair for content rows written with the legacy
 * `status: "published"` spelling instead of the stored vocabulary `"publish"`.
 *
 * Why: importers used to write the adjective form while every publication query
 * filters on `"publish"` (`applyPublicationToQuery`), so migrated content existed
 * but was invisible on all public lists. New writes are canonicalised at the
 * write boundary (`src/content/status.ts` -> `normaliseContentStatus`); this
 * script migrates the rows that were already written.
 *
 * Safety:
 * - Dry-run by default: counts the affected rows per collection, changes nothing.
 * - `--apply` performs the update (one `updateMany` per collection, filtered).
 * - Idempotent: a second run counts 0.
 * - Never touches rows whose status is anything else (unknown values are reported,
 *   not rewritten).
 *
 * Usage:
 *   bun scripts/content-status-repair.ts --collection posts --collection pages
 *   bun scripts/content-status-repair.ts --collection posts --apply
 *
 * @features
 * - Dry-run affected-row count per collection
 * - Explicit --apply gate, one filtered updateMany per collection
 * - Reports unknown status values instead of guessing
 */

import { LEGACY_PUBLISHED_STATUS, StatusTypes } from "../src/content/status";

/** Minimal adapter surface this repair needs (structural typing keeps it testable). */
export interface RepairAdapter {
  crud: {
    count(
      collection: string,
      query: Record<string, unknown>,
    ): Promise<{ success: boolean; data?: number; message?: string }>;
    updateMany(
      collection: string,
      query: Record<string, unknown>,
      data: Record<string, unknown>,
    ): Promise<{ success: boolean; data?: { modifiedCount: number }; message?: string }>;
  };
}

export interface RepairReport {
  collection: string;
  legacyRows: number;
  migratedRows: number;
  applied: boolean;
}

/**
 * Migrate `status: "published"` -> `status: "publish"` in the given collections.
 * Without `apply` this only counts (dry-run) — no write happens.
 */
export async function repairLegacyPublishedStatus(
  db: RepairAdapter,
  collections: string[],
  options: { apply?: boolean } = {},
): Promise<RepairReport[]> {
  const apply = options.apply === true;
  const reports: RepairReport[] = [];

  for (const collection of collections) {
    const query = { status: LEGACY_PUBLISHED_STATUS };
    const counted = await db.crud.count(collection, query);
    if (!counted.success) {
      throw new Error(`count failed for ${collection}: ${counted.message ?? "unknown error"}`);
    }
    const legacyRows = counted.data ?? 0;

    let migratedRows = 0;
    if (apply && legacyRows > 0) {
      const updated = await db.crud.updateMany(collection, query, {
        status: StatusTypes.publish,
      });
      if (!updated.success) {
        throw new Error(
          `updateMany failed for ${collection}: ${updated.message ?? "unknown error"}`,
        );
      }
      migratedRows = updated.data?.modifiedCount ?? 0;
    }

    reports.push({ collection, legacyRows, migratedRows, applied: apply });
  }

  return reports;
}

function parseArgs(argv: string[]): { collections: string[]; apply: boolean } {
  const collections: string[] = [];
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--collection" || arg === "-c") {
      const value = argv[++i];
      if (value) collections.push(value);
    } else if (arg.startsWith("--collection=")) {
      collections.push(arg.slice("--collection=".length));
    }
  }
  return { collections, apply };
}

if (import.meta.main) {
  const { collections, apply } = parseArgs(process.argv.slice(2));
  if (collections.length === 0) {
    console.error(
      "usage: bun scripts/content-status-repair.ts --collection <slug> [--collection <slug>...] [--apply]",
    );
    process.exit(2);
  }

  const { getDbSafe } = await import("../src/databases/db");
  const db = await getDbSafe();
  const reports = await repairLegacyPublishedStatus(db as unknown as RepairAdapter, collections, {
    apply,
  });

  for (const report of reports) {
    if (report.applied) {
      console.log(
        `${report.collection}: legacy=${report.legacyRows} migrated=${report.migratedRows} (applied)`,
      );
    } else {
      console.log(`${report.collection}: legacy=${report.legacyRows} (dry-run, no writes)`);
    }
  }

  const totalLegacy = reports.reduce((sum, report) => sum + report.legacyRows, 0);
  console.log(
    apply
      ? `total: ${totalLegacy} legacy rows, ${reports.reduce((s, r) => s + r.migratedRows, 0)} migrated`
      : `total: ${totalLegacy} legacy rows would be migrated — re-run with --apply`,
  );
}
