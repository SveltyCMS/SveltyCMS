/**
 * @file tests/integration/api/disaster-recovery-lifecycle.test.ts
 * @description End-to-end integration lifecycle tests for disaster recovery backups/restores,
 * schema migrations (plan → apply → verify → history), and content-sync forbidden collection gates.
 *
 * Features:
 * - Full backup round-trip: provision collection → seed sentinel → backup → validate →
 *   restore-plan → delete sentinel → restore → verify sentinel physically restored
 * - Full migration lifecycle: plan (non-destructive field addition) → apply → verify → history
 * - Content-sync forbidden system collection rejection (`auth_users` → HTTP 400)
 * - Real session-cookie requests (`skipTestSecret: true`) and exact HTTP status pinning
 * - Scoped `afterAll` cleanup deleting only the test-created backup directory plus DB reset
 */

import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanupTestDatabase,
  getApiBaseUrl,
  prepareAuthenticatedContext,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";
import { expectExactStatus, isJsonRecord, type JsonRecord } from "../helpers/negative-assertions";

const BASE_URL = getApiBaseUrl();
const STAMP = Date.now().toString(36);
const BACKUP_ROOT = path.resolve(process.cwd(), "storage", "backups");
const TEST_BACKUP_LABEL = `dr-lifecycle-${STAMP}`;
const COLLECTION = "dr_recovery_col";
const SENTINEL_MARKER = `dr-sentinel-${STAMP}`;

const BASE_SCHEMA: JsonRecord = {
  _id: COLLECTION,
  name: COLLECTION,
  fields: [
    { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
    { db_fieldName: "marker", label: "Marker", widget: { Name: "Input" }, type: "string" },
  ],
};

const MIGRATED_SCHEMA: JsonRecord = {
  _id: COLLECTION,
  name: COLLECTION,
  fields: [
    { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
    {
      db_fieldName: "marker",
      label: "Marker",
      widget: { Name: "Input" },
      type: "string",
      // A warning-severity change (required_added) makes requiresMigration=true;
      // a pure info-severity field_added is intentionally a no-op plan.
      required: true,
    },
    {
      db_fieldName: "dr_note",
      label: "DR Note",
      widget: { Name: "Input" },
      type: "string",
      required: false,
    },
  ],
};

let adminCookie = "";
let adminTenantId = "global";
const createdBackupPaths = new Set<string>();

function isStrictlyInsideBackupRoot(targetPath: string): boolean {
  const resolvedRoot = path.resolve(BACKUP_ROOT);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Issue a real HTTP request without `x-test-secret` so auth/RBAC/CSRF execute unbypassed. */
async function sendRaw(
  method: string,
  routePath: string,
  options: { cookie?: string; body?: unknown } = {},
): Promise<Response> {
  const upperMethod = method.toUpperCase();
  const url =
    upperMethod === "GET"
      ? `${BASE_URL}${routePath}${routePath.includes("?") ? "&" : "?"}_=${Date.now()}`
      : `${BASE_URL}${routePath}`;
  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: BASE_URL,
    Referer: `${BASE_URL}/`,
    "Cache-Control": "no-cache",
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  return safeFetch(url, {
    method: upperMethod,
    headers,
    skipTestSecret: true,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

function extractDataRecord(body: JsonRecord): JsonRecord {
  const level1 = isJsonRecord(body.data) ? body.data : body;
  return isJsonRecord(level1.data) ? level1.data : level1;
}

function extractEntries(body: JsonRecord): JsonRecord[] {
  const data = body.data;
  const candidate = Array.isArray(data)
    ? data
    : isJsonRecord(data) && Array.isArray(data.items)
      ? data.items
      : isJsonRecord(data) && Array.isArray(data.data)
        ? data.data
        : Array.isArray(body.items)
          ? body.items
          : [];
  return candidate.filter(isJsonRecord);
}

beforeAll(async () => {
  await waitForServer();
  adminCookie = await prepareAuthenticatedContext();
  expect(adminCookie.length, "admin session cookie must be non-empty").toBeGreaterThan(0);

  const authRes = await sendRaw("GET", "/api/auth", { cookie: adminCookie });
  const authBody = await expectExactStatus(authRes, 200, "GET /api/auth for admin");
  const userRecord = extractDataRecord(authBody);
  if (typeof userRecord.tenantId === "string" && userRecord.tenantId.trim().length > 0) {
    adminTenantId = userRecord.tenantId.trim();
  }

  const provisioned = (await testingAction("create-collection", {
    schema: BASE_SCHEMA,
  })) as JsonRecord;
  expect(
    provisioned.success,
    `create-collection ${COLLECTION}: ${JSON.stringify(provisioned)}`,
  ).toBe(true);

  const recompileRes = await sendRaw("POST", "/api/content-structure", {
    cookie: adminCookie,
    body: { action: "recompile" },
  });
  await expectExactStatus(recompileRes, 200, "POST /api/content-structure recompile");
}, 180_000);

afterAll(async () => {
  // Delete ONLY test-created backup directories strictly inside storage/backups.
  createdBackupPaths.add(path.join(BACKUP_ROOT, TEST_BACKUP_LABEL));
  for (const candidate of createdBackupPaths) {
    if (!isStrictlyInsideBackupRoot(candidate)) continue;
    try {
      await rm(path.resolve(candidate), { recursive: true, force: true });
    } catch {
      // catch-allow: backup directory may not exist if backup creation failed
    }
  }

  await cleanupTestDatabase();
});

describe("Suite 1 — Backup → Delete Data → Restore-Plan → Restore → Verify round-trip", () => {
  it("creates a backup, validates it, plans restore, recovers deleted sentinel entry", async () => {
    // 1. Create sentinel entry
    const createEntryRes = await sendRaw("POST", `/api/collections/${COLLECTION}`, {
      cookie: adminCookie,
      body: {
        title: `DR Sentinel ${STAMP}`,
        marker: SENTINEL_MARKER,
        status: "draft",
      },
    });
    const createEntryBody = await expectExactStatus(
      createEntryRes,
      201,
      `POST /api/collections/${COLLECTION}`,
    );
    const createdEntry = extractDataRecord(createEntryBody);
    const sentinelId = String(createdEntry._id ?? createdEntry.id ?? "");
    expect(sentinelId.length, "created sentinel entry must return _id").toBeGreaterThan(0);

    // 2. Create synchronous backup (no media)
    const backupRes = await sendRaw("POST", "/api/backups/create", {
      cookie: adminCookie,
      body: {
        label: TEST_BACKUP_LABEL,
        includeMedia: false,
        background: false,
      },
    });
    const backupBody = await expectExactStatus(backupRes, 200, "POST /api/backups/create");
    expect(backupBody.success).toBe(true);
    expect(isJsonRecord(backupBody.data), "backup response must include data").toBe(true);
    const backupData = backupBody.data as JsonRecord;

    const backupPath = typeof backupData.backupPath === "string" ? backupData.backupPath : "";
    expect(backupPath.length, "backupPath must be non-empty").toBeGreaterThan(0);
    expect(
      isStrictlyInsideBackupRoot(backupPath),
      `backupPath must stay strictly inside ${BACKUP_ROOT}: ${backupPath}`,
    ).toBe(true);
    createdBackupPaths.add(backupPath);

    expect(isJsonRecord(backupData.manifest), "manifest must be returned").toBe(true);
    const manifest = backupData.manifest as JsonRecord;
    expect(manifest.operationType).toBe("backup");

    // 3. Validate backup
    const validateRes = await sendRaw("POST", "/api/backups/validate", {
      cookie: adminCookie,
      body: { backupPath },
    });
    const validateBody = await expectExactStatus(validateRes, 200, "POST /api/backups/validate");
    expect(validateBody.success).toBe(true);
    expect(isJsonRecord(validateBody.data)).toBe(true);
    const validation = validateBody.data as JsonRecord;
    expect(validation.valid, `validation errors=${JSON.stringify(validation.errors)}`).toBe(true);
    expect(validation.checksumsValid).toBe(true);

    // 4. Create restore plan
    const planRes = await sendRaw("POST", "/api/backups/restore-plan", {
      cookie: adminCookie,
      body: { backupPath },
    });
    const planBody = await expectExactStatus(planRes, 200, "POST /api/backups/restore-plan");
    expect(planBody.success).toBe(true);
    expect(isJsonRecord(planBody.data)).toBe(true);
    const planWrapper = planBody.data as JsonRecord;
    expect(isJsonRecord(planWrapper.plan), "restore plan object must be returned").toBe(true);
    const plan = planWrapper.plan as JsonRecord;
    const planCollections = Array.isArray(plan.collections)
      ? plan.collections.filter(isJsonRecord)
      : [];
    const targetPlan = planCollections.find((col) => col.collection === COLLECTION);
    expect(
      targetPlan,
      `restore plan must include ${COLLECTION}; got=${JSON.stringify(planCollections)}`,
    ).toBeDefined();
    expect(targetPlan?.backupEntryCount).toBeGreaterThanOrEqual(1);
    expect(isJsonRecord(plan.summary), "restore plan summary must be returned").toBe(true);
    expect((plan.summary as JsonRecord).totalEntries).toBeGreaterThanOrEqual(1);

    // 5. Delete sentinel entry and confirm removal
    const deleteRes = await sendRaw("DELETE", `/api/collections/${COLLECTION}/${sentinelId}`, {
      cookie: adminCookie,
    });
    await expectExactStatus(deleteRes, 200, `DELETE /api/collections/${COLLECTION}/${sentinelId}`);

    const afterDeleteRes = await sendRaw("GET", `/api/collections/${COLLECTION}?limit=100`, {
      cookie: adminCookie,
    });
    const afterDeleteBody = await expectExactStatus(
      afterDeleteRes,
      200,
      `GET /api/collections/${COLLECTION} after delete`,
    );
    const afterDeleteEntries = extractEntries(afterDeleteBody);
    expect(
      afterDeleteEntries.some((entry) => entry.marker === SENTINEL_MARKER),
      `sentinel ${SENTINEL_MARKER} must be gone after DELETE`,
    ).toBe(false);

    // 6. Restore backup synchronously
    const restoreRes = await sendRaw("POST", "/api/backups/restore", {
      cookie: adminCookie,
      body: {
        backupPath,
        confirmed: true,
        background: false,
      },
    });
    const restoreBody = await expectExactStatus(restoreRes, 200, "POST /api/backups/restore");
    expect(restoreBody.success).toBe(true);

    // 7. Re-query collection and assert sentinel is physically restored
    const afterRestoreRes = await sendRaw("GET", `/api/collections/${COLLECTION}?limit=100`, {
      cookie: adminCookie,
    });
    const afterRestoreBody = await expectExactStatus(
      afterRestoreRes,
      200,
      `GET /api/collections/${COLLECTION} after restore`,
    );
    const afterRestoreEntries = extractEntries(afterRestoreBody);
    const restoredEntry = afterRestoreEntries.find((entry) => entry.marker === SENTINEL_MARKER);
    expect(
      restoredEntry,
      `sentinel ${SENTINEL_MARKER} must be physically restored; entries=${JSON.stringify(afterRestoreEntries).slice(0, 400)}`,
    ).toBeDefined();
    expect(restoredEntry?._id).toBe(sentinelId);
  });
});

describe("Suite 2 — Migration Plan → Apply → Verify → History lifecycle", () => {
  it("plans, applies, verifies, and records a non-destructive schema migration", async () => {
    // 1. Plan non-destructive field addition (`dr_note`)
    const planRes = await sendRaw("POST", "/api/migrations/plan", {
      cookie: adminCookie,
      body: { codeSchema: MIGRATED_SCHEMA },
    });
    const planBody = await expectExactStatus(planRes, 200, "POST /api/migrations/plan");
    expect(planBody.success).toBe(true);
    expect(isJsonRecord(planBody.data)).toBe(true);
    const plan = planBody.data as JsonRecord;
    const planId = typeof plan.planId === "string" ? plan.planId : "";
    expect(planId.length, "migration planId must be non-empty").toBeGreaterThan(0);
    expect(plan.collectionId).toBe(COLLECTION);
    expect(plan.requiresMigration).toBe(true);
    const changes = Array.isArray(plan.changes) ? plan.changes.filter(isJsonRecord) : [];
    expect(
      changes.some((c) => c.type === "field_added" && c.fieldName === "dr_note"),
      `plan changes must include field_added dr_note; got=${JSON.stringify(changes)}`,
    ).toBe(true);
    expect(
      changes.some((c) => c.type === "required_added" && c.fieldName === "marker"),
      `plan changes must include required_added marker; got=${JSON.stringify(changes)}`,
    ).toBe(true);
    expect(plan.risk).toBe("warning");

    // 2. Apply migration
    const applyRes = await sendRaw("POST", "/api/migrations/apply", {
      cookie: adminCookie,
      body: {
        planId,
        codeSchema: MIGRATED_SCHEMA,
        confirmed: true,
      },
    });
    const applyBody = await expectExactStatus(applyRes, 200, "POST /api/migrations/apply");
    expect(applyBody.success).toBe(true);
    expect(isJsonRecord(applyBody.data)).toBe(true);
    const applyResult = applyBody.data as JsonRecord;
    expect(applyResult.success).toBe(true);
    const migrationId = typeof applyResult.migrationId === "string" ? applyResult.migrationId : "";
    expect(migrationId.length, "applied migrationId must be non-empty").toBeGreaterThan(0);

    // 3. Verify migration (apply returns the ledger migrationId; verify resolves it)
    const verifyRes = await sendRaw("POST", "/api/migrations/verify", {
      cookie: adminCookie,
      body: {
        migrationId,
        codeSchema: MIGRATED_SCHEMA,
      },
    });
    const verifyBody = await expectExactStatus(verifyRes, 200, "POST /api/migrations/verify");
    expect(verifyBody.success).toBe(true);
    expect(isJsonRecord(verifyBody.data)).toBe(true);
    const verifyResult = verifyBody.data as JsonRecord;
    expect(
      verifyResult.passed,
      `verifyMigration failed: ${JSON.stringify(verifyResult).slice(0, 400)}`,
    ).toBe(true);
    expect(verifyResult.dataCorruptionDetected).toBe(false);

    // 4. Inspect migration history ledger
    const historyRes = await sendRaw(
      "GET",
      `/api/migrations/history?collectionId=${encodeURIComponent(COLLECTION)}`,
      { cookie: adminCookie },
    );
    const historyBody = await expectExactStatus(historyRes, 200, "GET /api/migrations/history");
    expect(historyBody.success).toBe(true);
    const history = Array.isArray(historyBody.data) ? historyBody.data.filter(isJsonRecord) : [];
    const appliedRecord = history.find(
      (record) => record.collectionId === COLLECTION && record.migrationId === migrationId,
    );
    expect(
      appliedRecord,
      `migration history must include applied record ${migrationId}; got=${JSON.stringify(history).slice(0, 400)}`,
    ).toBeDefined();
    expect(appliedRecord?.status).toBe("applied");
  });
});

describe("Suite 3 — Content-sync forbidden collection rejection", () => {
  it("rejects creating a sync channel targeting auth_users with 400", async () => {
    const res = await sendRaw("POST", "/api/content-sync/channels", {
      cookie: adminCookie,
      body: {
        label: `Forbidden Auth Users ${STAMP}`,
        source: { tenantId: adminTenantId, label: "Source Env" },
        target: { tenantId: adminTenantId, label: "Target Env" },
        collections: ["auth_users"],
      },
    });
    const body = await expectExactStatus(
      res,
      400,
      "POST /api/content-sync/channels with auth_users",
    );
    expect(body.success).toBe(false);
    expect(String(body.message ?? "")).toMatch(/auth_users|sensitive|forbidden|cannot be synced/i);
  });
});
