#!/usr/bin/env bun
/**
 * @file scripts/maintenance/repair-misstamped-timestamps.ts
 * @description One-off, operator-driven repair for rows whose timestamps were
 * stored as local wall-clock on a non-UTC DB session and then labelled `Z`
 * (API-12). The adapter fix (`SET time_zone = '+00:00'`) prevents *new*
 * mis-stamps; this script shifts rows that were already written.
 *
 * The correct offset is not recoverable automatically, so the operator supplies
 * the DB session's offset from UTC explicitly. `--offset-minutes` is that offset
 * in minutes, positive east of UTC (a session on UTC+5 passes `300`). Because
 * the stored, mislabelled instant equals the true UTC instant **plus** the
 * session offset, the repair subtracts it.
 *
 * Safety:
 * - Dry-run by default: counts and samples the affected rows, writes nothing.
 * - `--apply` is an explicit opt-in; it rewrites one column per row and never
 *   touches any other field.
 * - When the adapter exposes `repairStoredTimestamp` (MariaDB/MySQL), the write
 *   is a surgical single-column UPDATE — the normal `crud.update` path treats
 *   `createdAt` as insert-only and re-stamps `updatedAt`. Other engines fall
 *   back to `crud.update`.
 * - Never runs automatically; nothing in the app imports it.
 *
 * Usage:
 *   bun scripts/maintenance/repair-misstamped-timestamps.ts \
 *     --collection content_revisions --field createdAt --offset-minutes 300
 *   bun scripts/maintenance/repair-misstamped-timestamps.ts \
 *     --collection content_revisions --field createdAt --offset-minutes 300 --apply
 *   bun scripts/maintenance/repair-misstamped-timestamps.ts \
 *     --collection system_website_tokens --field createdAt --offset-minutes 300 \
 *     --tenant tenant_abc --apply
 *
 * @features
 * - Offset-aware ISO timestamp shifting, pure and unit-testable
 * - Dry-run vs `--apply` decision with per-row surgical writes
 * - Tenant-scoped reads via `crud.findMany`, paginated
 * - No `any`; errors raised via `AppError`
 */

import { AppError } from "../../src/utils/error-handling";

/** Page size for the offset-paginated read loop. */
const PAGE_SIZE = 1000;

/** A row as returned by `crud.findMany` (only the fields this tool reads). */
export interface RepairRow {
  _id?: unknown;
  id?: unknown;
  [field: string]: unknown;
}

/** One planned timestamp shift. */
export interface TimestampShift {
  id: string;
  before: string;
  after: string;
}

/** Pure shift plan for a batch of rows. */
export interface RepairPlan {
  field: string;
  offsetMinutes: number;
  scanned: number;
  skipped: number;
  changes: TimestampShift[];
}

/** Options accepted by {@link repairMisstampedTimestamps}. */
export interface RepairOptions {
  collection: string;
  field: string;
  offsetMinutes: number;
  apply?: boolean;
  tenantId?: string | null;
}

/** Summary returned by {@link repairMisstampedTimestamps}. */
export interface RepairReport {
  collection: string;
  field: string;
  offsetMinutes: number;
  scanned: number;
  skipped: number;
  wouldChange: number;
  applied: number;
  dryRun: boolean;
  changes: TimestampShift[];
}

/**
 * Minimal structural adapter surface this script needs. Kept structural so the
 * shift/decision logic is unit-testable with a fake adapter.
 */
export interface TimestampRepairAdapter {
  type?: string;
  crud: {
    findMany(
      collection: string,
      query: Record<string, unknown>,
      options?: { limit?: number; offset?: number; tenantId?: string | null },
    ): Promise<{
      success: boolean;
      data?: RepairRow[];
      message?: string;
    }>;
    update(
      collection: string,
      id: string,
      data: Record<string, unknown>,
      options?: { tenantId?: string | null },
    ): Promise<{ success: boolean; message?: string }>;
  };
  /** MariaDB/MySQL surgical single-column repair hook (see `adapter-core.ts`). */
  repairStoredTimestamp?(
    collection: string,
    id: string,
    field: string,
    isoTimestamp: string,
    options?: { tenantId?: string | null },
  ): Promise<{ success: boolean; data?: { affected: number }; message?: string }>;
}

/**
 * Add (or subtract) `minutes` from a timestamp, returning a canonical ISO string.
 *
 * Pure and deterministic — the building block for {@link planTimestampRepair}.
 * An unparseable input is an error, never silently treated as "now".
 */
export function shiftIsoByMinutes(value: string, minutes: number): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(`Invalid ISO timestamp "${value}"`, 400, "INVALID_TIMESTAMP");
  }
  return new Date(parsed.getTime() + minutes * 60_000).toISOString();
}

/**
 * Compute the repair plan for a batch of rows without writing anything.
 *
 * `offsetMinutes` is the DB session's offset from UTC (positive east of UTC), so
 * the stored instant is shifted by `-offsetMinutes` to recover UTC. Rows whose
 * field is missing, non-temporal or already canonical after the shift are
 * counted as `skipped` / left untouched.
 */
export function planTimestampRepair(
  rows: readonly RepairRow[],
  field: string,
  offsetMinutes: number,
): RepairPlan {
  const changes: TimestampShift[] = [];
  let skipped = 0;

  for (const row of rows) {
    const idValue = row._id ?? row.id;
    const id =
      typeof idValue === "string" ? idValue : typeof idValue === "number" ? String(idValue) : "";
    if (!id) {
      skipped++;
      continue;
    }

    const raw = row[field];
    let before: string;
    if (typeof raw === "string") {
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) {
        skipped++;
        continue;
      }
      before = parsed.toISOString();
    } else if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
      before = raw.toISOString();
    } else {
      skipped++;
      continue;
    }

    const after = shiftIsoByMinutes(before, -offsetMinutes);
    if (after === before) continue; // offset 0 — nothing to do
    changes.push({ id, before, after });
  }

  return { field, offsetMinutes, scanned: rows.length, skipped, changes };
}

/**
 * Read every matching row (paginated, tenant-scoped) and, only with `apply`,
 * shift the target field by the operator-supplied offset.
 */
export async function repairMisstampedTimestamps(
  db: TimestampRepairAdapter,
  options: RepairOptions,
): Promise<RepairReport> {
  const { collection, field, offsetMinutes, apply = false, tenantId } = options;

  const changes: TimestampShift[] = [];
  let scanned = 0;
  let skipped = 0;
  let offset = 0;

  for (;;) {
    const findOptions: { limit: number; offset: number; tenantId?: string | null } = {
      limit: PAGE_SIZE,
      offset,
    };
    if (tenantId !== undefined) findOptions.tenantId = tenantId;

    const page = await db.crud.findMany(collection, {}, findOptions);
    if (!page.success) {
      throw new AppError(
        `Failed to read ${collection}: ${page.message ?? "unknown error"}`,
        500,
        "TIMESTAMP_REPAIR_READ_FAILED",
      );
    }

    const rows = page.data ?? [];
    const plan = planTimestampRepair(rows, field, offsetMinutes);
    scanned += plan.scanned;
    skipped += plan.skipped;
    changes.push(...plan.changes);

    if (rows.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  let applied = 0;
  if (apply) {
    const writeOptions = tenantId !== undefined ? { tenantId } : undefined;
    for (const change of changes) {
      if (typeof db.repairStoredTimestamp === "function") {
        const result = await db.repairStoredTimestamp(
          collection,
          change.id,
          field,
          change.after,
          writeOptions,
        );
        if (!result.success) {
          throw new AppError(
            `Failed to repair ${collection}/${change.id}: ${result.message ?? "unknown error"}`,
            500,
            "TIMESTAMP_REPAIR_WRITE_FAILED",
          );
        }
      } else {
        const result = await db.crud.update(
          collection,
          change.id,
          { [field]: change.after },
          writeOptions,
        );
        if (!result.success) {
          throw new AppError(
            `Failed to repair ${collection}/${change.id}: ${result.message ?? "unknown error"}`,
            500,
            "TIMESTAMP_REPAIR_WRITE_FAILED",
          );
        }
      }
      applied++;
    }
  }

  return {
    collection,
    field,
    offsetMinutes,
    scanned,
    skipped,
    wouldChange: changes.length,
    applied,
    dryRun: !apply,
    changes,
  };
}

function parseArgs(argv: string[]): RepairOptions & { apply: boolean } {
  let collection: string | undefined;
  let field: string | undefined;
  let offsetMinutes: number | undefined;
  let tenantId: string | undefined;
  let apply = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--collection" || arg === "-c") {
      collection = argv[++i];
    } else if (arg.startsWith("--collection=")) {
      collection = arg.slice("--collection=".length);
    } else if (arg === "--field" || arg === "-f") {
      field = argv[++i];
    } else if (arg.startsWith("--field=")) {
      field = arg.slice("--field=".length);
    } else if (arg === "--offset-minutes" || arg === "-o") {
      offsetMinutes = Number(argv[++i]);
    } else if (arg.startsWith("--offset-minutes=")) {
      offsetMinutes = Number(arg.slice("--offset-minutes=".length));
    } else if (arg === "--tenant" || arg === "-t") {
      tenantId = argv[++i];
    } else if (arg.startsWith("--tenant=")) {
      tenantId = arg.slice("--tenant=".length);
    }
  }

  if (!collection) {
    throw new AppError("Missing --collection <id>", 400, "INVALID_ARGUMENTS");
  }
  if (!field) {
    throw new AppError("Missing --field <name>", 400, "INVALID_ARGUMENTS");
  }
  if (offsetMinutes === undefined || !Number.isFinite(offsetMinutes)) {
    throw new AppError("Missing or invalid --offset-minutes <n>", 400, "INVALID_ARGUMENTS");
  }

  return {
    collection,
    field,
    offsetMinutes,
    apply,
    ...(tenantId !== undefined ? { tenantId } : {}),
  };
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  const { getDbSafe } = await import("../../src/databases/db");
  const db = (await getDbSafe()) as unknown as TimestampRepairAdapter;

  const report = await repairMisstampedTimestamps(db, options);

  for (const change of report.changes.slice(0, 10)) {
    console.log(`${change.id}: ${change.before} -> ${change.after}`);
  }
  if (report.changes.length > 10) {
    console.log(`… ${report.changes.length - 10} more`);
  }

  console.log(
    report.dryRun
      ? `${report.collection}.${report.field}: scanned=${report.scanned} skipped=${report.skipped} wouldChange=${report.wouldChange} (dry-run, no writes) — re-run with --apply`
      : `${report.collection}.${report.field}: scanned=${report.scanned} skipped=${report.skipped} applied=${report.applied} (offsetMinutes=${report.offsetMinutes})`,
  );
}
