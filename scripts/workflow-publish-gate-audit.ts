#!/usr/bin/env bun
/**
 * @file scripts/workflow-publish-gate-audit.ts
 * @description Dry-run listing of workflow definitions whose publication gate is
 * OFF, with the number of enrolled entries that would become gated if an admin
 * switched it on.
 *
 * Why: `gatePublication` is a per-definition switch that defaults to `false` in
 * the schema, so every install that predates the builder checkbox keeps
 * publishing without review. Flipping the column default would silently block
 * publishing on those installs; instead the operator sees the blast radius first
 * and opts a collection in from the builder (`/config/workflows` → "Require
 * review before publishing" → save).
 *
 * What it does (read-only, never writes):
 * - reads every `workflow_definitions` row reachable for the tenant
 * - splits them into already-gated / ungated
 * - per ungated definition: counts enrolled `workflow_instances`, how many sit in
 *   a final state (still publishable) and how many would be refused
 *
 * Usage:
 *   bun scripts/workflow-publish-gate-audit.ts                 # all tenants
 *   bun scripts/workflow-publish-gate-audit.ts --tenant <id>
 *   bun scripts/workflow-publish-gate-audit.ts --db <file>      # one sqlite file
 *   bun scripts/workflow-publish-gate-audit.ts --json
 *
 * Exit codes: 0 = reported, 2 = usage/connection error.
 *
 * @features
 * - Dry-run only (no writes, no cache invalidation)
 * - Per-definition enrolled / would-be-gated counts
 * - `--json` for machine-readable reports
 * - `--db` to audit a SQLite backup without the configured database
 */

import type { DatabaseId } from "../src/databases/db-interface";

const DEFINITIONS_COLLECTION = "workflow_definitions";
const INSTANCES_COLLECTION = "workflow_instances";
/** Instances per definition; a run that hits the cap says so instead of silently truncating. */
const INSTANCE_LIMIT = 20_000;

interface CliArgs {
  json: boolean;
  tenantId?: string;
  dbPath?: string;
  help: boolean;
}

const USAGE = `usage: bun scripts/workflow-publish-gate-audit.ts [--tenant <id>] [--db <file>] [--json]

  --tenant <id>  restrict to one tenant (default: all rows reachable)
  --db <file>    audit a SQLite file directly instead of the configured database
  --json         print the report as JSON
  --help         this text

Read-only: prints how many enrolled entries would become gated if the
definition's "Require review before publishing" switch were turned on.`;

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--tenant") args.tenantId = argv[++index];
    else if (arg.startsWith("--tenant=")) args.tenantId = arg.slice("--tenant=".length);
    else if (arg === "--db") args.dbPath = argv[++index];
    else if (arg.startsWith("--db=")) args.dbPath = arg.slice("--db=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

/** One ungated definition and what switching its gate on would do. */
export interface UngatedWorkflowRow {
  workflowId: string;
  collectionId: string;
  name: string;
  enrolled: number;
  inFinalState: number;
  wouldBeGated: number;
  /** True when a definition has more instances than the per-run cap. */
  truncated: boolean;
}

export interface PublishGateAuditReport {
  dryRun: true;
  definitions: number;
  alreadyGated: number;
  ungated: UngatedWorkflowRow[];
  totalEnrolled: number;
  totalWouldBeGated: number;
}

/** `states` is a JSON column: a string on SQL engines, an array in memory. */
function asArray(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** SQLite stores booleans as 0/1, mariadb/postgres as BOOLEAN — coerce all three. */
export function isGateArmed(raw: unknown): boolean {
  return raw === true || raw === 1 || raw === "true" || raw === "1";
}

type CrudLike = {
  findMany: (
    collection: string,
    query: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<{ success?: boolean; data?: unknown[] }>;
};

/**
 * Read-only audit. Split out from `import.meta.main` so a fixture test can drive
 * it with a stub CRUD surface.
 */
export async function auditPublishGate(
  crud: CrudLike,
  tenantId?: string,
): Promise<PublishGateAuditReport> {
  const opts = tenantId ? { tenantId: tenantId as DatabaseId } : {};
  const definitions = await crud.findMany(DEFINITIONS_COLLECTION, {}, opts);
  const rows = definitions?.success && Array.isArray(definitions.data) ? definitions.data : [];

  const report: PublishGateAuditReport = {
    dryRun: true,
    definitions: rows.length,
    alreadyGated: 0,
    ungated: [],
    totalEnrolled: 0,
    totalWouldBeGated: 0,
  };

  for (const rawDefinition of rows) {
    const definition = rawDefinition as Record<string, unknown>;
    if (isGateArmed(definition.gatePublication)) {
      report.alreadyGated += 1;
      continue;
    }

    const collectionId = String(definition.collectionId ?? "");
    const finalStates = new Set(
      asArray(definition.states)
        .filter((state) => state.isFinal === true)
        .map((state) => String(state.id ?? "")),
    );

    let enrolled = 0;
    let inFinalState = 0;
    let truncated = false;
    if (collectionId) {
      const instances = await crud.findMany(
        INSTANCES_COLLECTION,
        { collectionId },
        { ...opts, limit: INSTANCE_LIMIT },
      );
      const instanceRows =
        instances?.success && Array.isArray(instances.data) ? instances.data : [];
      enrolled = instanceRows.length;
      truncated = enrolled >= INSTANCE_LIMIT;
      for (const instance of instanceRows) {
        const currentState = String((instance as Record<string, unknown>).currentState ?? "");
        if (finalStates.has(currentState)) inFinalState += 1;
      }
    }

    const row: UngatedWorkflowRow = {
      workflowId: String(definition._id ?? definition.id ?? ""),
      collectionId,
      name: String(definition.name ?? collectionId),
      enrolled,
      inFinalState,
      wouldBeGated: enrolled - inFinalState,
      truncated,
    };
    report.ungated.push(row);
    report.totalEnrolled += row.enrolled;
    report.totalWouldBeGated += row.wouldBeGated;
  }

  return report;
}

export function formatReport(report: PublishGateAuditReport): string {
  const lines: string[] = [
    "Review-before-publish gate — DRY RUN, nothing written.",
    `definitions=${report.definitions} alreadyGated=${report.alreadyGated} ungated=${report.ungated.length}`,
  ];

  if (report.ungated.length === 0) {
    lines.push("Every definition gates publishing. Nothing to review.");
    return lines.join("\n");
  }

  lines.push("", "Ungated definitions (publishing is NOT blocked by review today):");
  for (const row of report.ungated) {
    lines.push(
      `  ${row.collectionId || "?"} — "${row.name}": enrolled=${row.enrolled} ` +
        `inFinalState=${row.inFinalState} wouldBeGated=${row.wouldBeGated}` +
        (row.truncated ? ` (capped at ${INSTANCE_LIMIT} instances)` : ""),
    );
  }
  lines.push(
    "",
    `total: enrolled=${report.totalEnrolled} wouldBeGated=${report.totalWouldBeGated}`,
    "Switch one on: /config/workflows → select the collection → tick " +
      '"Require review before publishing" → Save. Entries already in a final ' +
      "state stay publishable.",
  );
  return lines.join("\n");
}

if (import.meta.main) {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    process.exit(2);
  }
  if (args.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const { getDbSafe } = await import("../src/databases/db");

  if (args.dbPath) {
    // `--db`: audit a SQLite file (fixture run, restored backup) instead of the
    // database configured in config/private.ts.
    const { SQLiteAdapter } = await import("../src/databases/sqlite/sqlite-adapter");
    const { setGlobal } = await import("../src/utils/native-utils");
    const adapter = new SQLiteAdapter();
    const connected = await adapter.connect(args.dbPath);
    if (!connected.success) {
      console.error(`cannot open ${args.dbPath}: ${connected.message ?? "connect failed"}`);
      process.exit(2);
    }
    // Same globals `getDbSafe()` reads (`src/databases/db.ts`).
    setGlobal("__DB_ADAPTER_INSTANCE__", adapter);
    setGlobal("__BOOT_PHASE__", "READY");
    setGlobal("__DB_INIT_PROMISE__", Promise.resolve({ adapter, auth: null }));
  } else {
    await getDbSafe();
  }

  const { dbAdapter } = await import("../src/databases/db");
  const report = await auditPublishGate(dbAdapter.crud as unknown as CrudLike, args.tenantId);
  console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report));
  process.exit(0);
}
