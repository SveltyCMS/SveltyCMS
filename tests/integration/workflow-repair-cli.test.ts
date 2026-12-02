/**
 * @file tests/integration/workflow-repair-cli.test.ts
 * @description End-to-end fixture run of `scripts/repair-workflow-instances.ts`.
 *
 * Builds a SQLite file with a definition, one healthy instance and one stranded
 * instance (a stage the definition never had), then runs the real CLI three times:
 * dry-run (must not write), --apply (must repair), --apply again (must be a no-op).
 * Counts are read back from the database, not from the CLI's own claim.
 */
import "../../src/utils/v8-shim";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import { WORKFLOW_NEEDS_MIGRATION } from "@src/services/background/workflow-migration";

const REPO = resolve(import.meta.dir, "../..");
const DB_DIR = resolve(REPO, "config/test-database");
const DB_PATH = resolve(DB_DIR, "repair-cli-fixture.sqlite");
const TENANT = "cli-tenant";
const COLLECTION = "posts";

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
  report: any;
}

function runCli(args: string[]): CliRun {
  const proc = Bun.spawnSync({
    cmd: ["bun", "scripts/repair-workflow-instances.ts", "--db", DB_PATH, "--json", ...args],
    cwd: REPO,
    env: { ...process.env, TEST_MODE: "true" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = proc.stdout.toString();
  const stderr = proc.stderr.toString();
  let report: any = null;
  const start = stdout.indexOf("{");
  if (start >= 0) {
    try {
      report = JSON.parse(stdout.slice(start));
    } catch {
      report = null;
    }
  }
  return { code: proc.exitCode ?? -1, stdout, stderr, report };
}

let adapter:
  | (IDBAdapter & { provision: () => Promise<void>; disconnect: () => Promise<void> })
  | null = null;

async function instance(entryId: string): Promise<any> {
  const listed = await (adapter as IDBAdapter).crud.findMany(
    "workflow_instances",
    { entryId } as any,
    { tenantId: TENANT as unknown as DatabaseId, bypassCache: true } as any,
  );
  return (listed as any)?.data?.[0];
}

beforeAll(async () => {
  mkdirSync(DB_DIR, { recursive: true });
  try {
    unlinkSync(DB_PATH);
  } catch {}

  const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
  const db = new SQLiteAdapter() as unknown as typeof adapter;
  const connected = await db!.connect(DB_PATH);
  if (!(connected as any).success) throw new Error("fixture connect failed");
  await db!.provision();
  adapter = db;

  const definition = {
    _id: "wf-cli",
    tenantId: TENANT,
    collectionId: COLLECTION,
    name: "CLI fixture",
    gatePublication: true,
    states: [
      { id: "draft", label: "Draft", isInitial: true },
      { id: "published", label: "Published", isFinal: true },
    ],
    transitions: [{ id: "t-publish", from: "draft", to: "published" }],
  };
  const defInsert = await db!.crud.insert(
    "workflow_definitions" as any,
    definition as any,
    {
      tenantId: TENANT as unknown as DatabaseId,
    } as any,
  );
  if (!(defInsert as any).success) throw new Error("fixture definition insert failed");

  // healthy: sits in the definition's initial stage
  await db!.crud.insert(
    "workflow_instances",
    {
      entryId: "healthy-1",
      collectionId: COLLECTION,
      tenantId: TENANT,
      currentState: "draft",
      history: [],
    } as any,
    { tenantId: TENANT as unknown as DatabaseId } as any,
  );
  // stranded: stage no definition ever had (what a removed step leaves behind)
  await db!.crud.insert(
    "workflow_instances",
    {
      entryId: "stranded-1",
      collectionId: COLLECTION,
      tenantId: TENANT,
      currentState: "ghost-stage",
      history: [],
    } as any,
    { tenantId: TENANT as unknown as DatabaseId } as any,
  );
  await db!.disconnect();
}, 120_000);

afterAll(async () => {
  try {
    unlinkSync(DB_PATH);
  } catch {}
});

describe("scripts/repair-workflow-instances.ts", () => {
  it("lists stranded instances in dry-run without writing", async () => {
    const run = runCli([]);
    expect(run.stderr).not.toContain("error:");
    expect(run.code).toBe(0);
    expect(run.report.dryRun).toBe(true);
    expect(run.report.details).toEqual([
      expect.objectContaining({
        entryId: "stranded-1",
        fromState: "ghost-stage",
        toState: WORKFLOW_NEEDS_MIGRATION,
        reason: "unknown-stage",
      }),
    ]);
    // Counts are structural: 2 instances scanned, 1 unchanged, 1 flagged.
    expect(run.report.scanned).toBe(2);
    expect(run.report.unchanged).toBe(1);
    expect(run.report.flagged).toBe(1);
    expect(run.report.dryRun).toBe(true);
  });

  it("leaves the fixture untouched after a dry-run", async () => {
    const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
    const db = new SQLiteAdapter() as unknown as typeof adapter;
    await db!.connect(DB_PATH);
    adapter = db;
    expect((await instance("stranded-1")).currentState).toBe("ghost-stage");
    expect((await instance("stranded-1")).history).toHaveLength(0);
    expect((await instance("healthy-1")).currentState).toBe("draft");
    await db!.disconnect();
  });

  it("repairs on --apply and reports zero work on the next run", async () => {
    const applied = runCli(["--apply"]);
    expect(applied.code).toBe(0);
    expect(applied.report.dryRun).toBe(false);
    expect(applied.report.flagged).toBe(1);
    expect(applied.report.conflicts).toBe(0);

    const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
    const db = new SQLiteAdapter() as unknown as typeof adapter;
    await db!.connect(DB_PATH);
    adapter = db;
    const repaired = await instance("stranded-1");
    expect(repaired.currentState).toBe(WORKFLOW_NEEDS_MIGRATION);
    expect(repaired.history).toHaveLength(1);
    expect(repaired.history[0].fromState).toBe("ghost-stage");
    expect((await instance("healthy-1")).currentState).toBe("draft");
    await db!.disconnect();

    // Idempotent: the second pass counts the flagged row, writes nothing.
    const again = runCli(["--apply"]);
    expect(again.code).toBe(0);
    expect(again.report.flagged).toBe(0);
    expect(again.report.alreadyFlagged).toBe(1);
  });

  it("rejects an unknown argument instead of guessing", () => {
    const run = runCli(["--nonsense"]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("unknown argument");
  });
});
