#!/usr/bin/env bun
/**
 * @file scripts/repair-workflow-instances.ts
 * @description Idempotent repair for workflow instances that a definition change
 * left without a valid stage.
 *
 * Why: a workflow definition is replaced as a whole (`saveWorkflow` writes
 * `states` + `transitions` in one go) while every enrolled entry keeps the stage
 * id it was enrolled in. Before the migration pass existed, an edited definition
 * left such entries with zero transitions: `assertPublishAllowed` refused them
 * forever and the entry UI offered nothing to click. New saves migrate the
 * instances inline; this script sweeps the rows that were stranded earlier (or by
 * a forced definition delete).
 *
 * What it does per instance:
 * - stage still in the definition and reachable -> unchanged;
 * - instance already marked `__needs_migration__` and its origin stage is back ->
 *   restored to that stage (id match only: the previous labels are gone);
 * - stage missing / dead end / ambiguous -> marked `__needs_migration__` with a
 *   trail entry, so the admin sees it and can re-enrol it from the entry UI;
 * - collection has no definition any more -> reported as orphan (`--purge-orphans`
 *   deletes those rows on `--apply`).
 *
 * Safety:
 * - Dry-run by default (counts + per-row detail, no write). `--apply` writes.
 * - Idempotent: a second `--apply` reports `repaired=0 flagged=0` (rows already
 *   flagged are counted as `alreadyFlagged`).
 * - Writes go through the same compare-and-swap as a transition, so a concurrent
 *   reviewer move is reported as `conflicts`, never overwritten.
 *
 * Usage:
 *   bun scripts/repair-workflow-instances.ts                 # dry-run, all tenants
 *   bun scripts/repair-workflow-instances.ts --apply
 *   bun scripts/repair-workflow-instances.ts --tenant <id> --apply
 *   bun scripts/repair-workflow-instances.ts --purge-orphans --apply --json
 *
 * Exit codes: 0 = reported/applied, 1 = conflicts remain (re-run), 2 = usage error.
 *
 * @features
 * - Dry-run default with per-entry detail
 * - Explicit --apply gate
 * - Orphan reporting and optional purge
 * - `--json` for machine-readable reports
 */

import type { WorkflowRepairReport } from "../src/services/background/workflow-service";

interface CliArgs {
  apply: boolean;
  purgeOrphans: boolean;
  json: boolean;
  tenantId?: string;
  dbPath?: string;
  help: boolean;
}

const USAGE = `usage: bun scripts/repair-workflow-instances.ts [--apply] [--purge-orphans] [--tenant <id>] [--db <file>] [--json]

  --apply          write the repairs (default: dry-run, counts only)
  --purge-orphans  with --apply, delete instances whose collection has no definition
  --tenant <id>    restrict to one tenant (default: all rows reachable)
  --db <file>      repair a SQLite file directly instead of the configured database
  --json           print the report as JSON
  --help           this text`;

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    apply: false,
    purgeOrphans: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--purge-orphans") args.purgeOrphans = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--tenant") args.tenantId = argv[++index];
    else if (arg.startsWith("--tenant=")) args.tenantId = arg.slice("--tenant=".length);
    else if (arg === "--db") args.dbPath = argv[++index];
    else if (arg.startsWith("--db=")) args.dbPath = arg.slice("--db=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

/** One line per reported entry, then the totals the operator acts on. */
export function formatReport(report: WorkflowRepairReport): string {
  const lines = report.details.map(
    (detail) =>
      `  ${detail.collectionId}/${detail.entryId}: ${detail.fromState} -> ${detail.toState} (${detail.reason})`,
  );
  const mode = report.dryRun ? "dry-run, no writes — re-run with --apply" : "applied";
  lines.push(
    `total: scanned=${report.scanned} repaired=${report.repaired} flagged=${report.flagged} ` +
      `alreadyFlagged=${report.alreadyFlagged} unchanged=${report.unchanged} ` +
      `orphans=${report.orphans} purged=${report.purged} conflicts=${report.conflicts} (${mode})`,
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
  const { workflowService } = await import("../src/services/background/workflow-service");

  if (args.dbPath) {
    // `--db`: repair one SQLite file directly (fixture runs, restored backups)
    // instead of the database configured in config/private.ts.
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
    // A restored/older file may predate a system table; the bootstrap is
    // idempotent, so running it here only fills in what is missing.
    try {
      await (adapter as unknown as { provision?: () => Promise<void> }).provision?.();
    } catch (err) {
      console.error(`provision warned: ${(err as Error).message}`);
    }
  } else {
    // Boots the adapter from config/private.ts — the database the app serves.
    await getDbSafe();
  }
  const report = await workflowService.repairStrandedInstances({
    tenantId: args.tenantId,
    dryRun: !args.apply,
    purgeOrphans: args.purgeOrphans,
    actorId: "cli:repair-workflow-instances",
  });

  console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report));
  process.exit(report.conflicts > 0 ? 1 : 0);
}
