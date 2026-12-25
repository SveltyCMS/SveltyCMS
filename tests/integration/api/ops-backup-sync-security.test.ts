/**
 * @file tests/integration/api/ops-backup-sync-security.test.ts
 * @description Integration security tests for `/api/backups/*` and `/api/content-sync/*`
 * covering authentication, editor RBAC denials, path-traversal containment, confirmation gates,
 * job-status lookup isolation, backup creation/cleanup, and same-tenant channel CRUD.
 *
 * Features:
 * - Unauthenticated `401 UNAUTHORIZED` and editor `403 FORBIDDEN` on backup and content-sync routes
 * - Backup validation missing-param (`400 MISSING_PARAM`) and path-traversal rejection (`valid: false`)
 * - Backup restore confirmation gate (`400 CONFIRMATION_REQUIRED`) and nonexistent job lookup (`404`)
 * - Synchronous backup creation (`200`) with manifest/checksum verification and scoped test-dir cleanup
 * - Content-sync channel CRUD (`POST` `201`, `GET` `200`, `PATCH` `200`, `DELETE` `200`, missing `404`)
 * - Content-sync plan validation (`400 MISSING_PARAM`, unknown `404`, disabled `400 CHANNEL_DISABLED`)
 */

import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authGet,
  authJson,
  cleanupTestDatabase,
  getApiBaseUrl,
  loginAs,
  prepareAuthenticatedContext,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";
import {
  expectErrorEnvelope,
  expectExactStatus,
  isJsonRecord,
  type JsonRecord,
} from "../helpers/negative-assertions";

const BASE_URL = getApiBaseUrl();
const STAMP = Date.now().toString(36);
const BACKUP_ROOT = path.resolve(process.cwd(), "storage", "backups");
const TEST_BACKUP_LABEL = `ops-sec-${STAMP}`;

const EDITOR_USER = {
  email: `ops-backup-editor-${STAMP}@example.com`,
  password: "EditorPass456!",
  username: `ops-backup-editor-${STAMP}`,
  role: "editor",
} as const;

const AUTH_REQUIRED = {
  status: 401,
  code: "UNAUTHORIZED",
  message: "Authentication required",
} as const;

const FORBIDDEN = {
  status: 403,
  code: "FORBIDDEN",
} as const;

let adminCookie = "";
let editorCookie = "";
let adminTenantId = "global";
const createdBackupPaths = new Set<string>();
const createdChannelIds = new Set<string>();

/**
 * Assert the `errorResponse()` envelope from catch-all handlers:
 * `{ success: false, message, error: { code, status } }`.
 */
function expectHandlerError(
  result: { status: number; body: unknown },
  expectedStatus: number,
  expectedCode: string,
  label: string,
): JsonRecord {
  const body = isJsonRecord(result.body) ? result.body : {};
  const errObj = isJsonRecord(body.error) ? body.error : {};
  const serialized = JSON.stringify(body).slice(0, 400);
  expect(result.status, `${label}: status; body=${serialized}`).toBe(expectedStatus);
  expect(body.success, `${label}: success=false; body=${serialized}`).toBe(false);
  expect(errObj.code, `${label}: error.code; body=${serialized}`).toBe(expectedCode);
  expect(errObj.status, `${label}: error.status; body=${serialized}`).toBe(expectedStatus);
  return body;
}

/** Issue a real HTTP request without `x-test-secret` so auth/RBAC/CSRF run unbypassed. */
async function sendRaw(
  method: string,
  routePath: string,
  options: { cookie?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: BASE_URL,
    Referer: `${BASE_URL}/`,
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  return safeFetch(`${BASE_URL}${routePath}`, {
    method,
    headers,
    skipTestSecret: true,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

function extractUserRecord(body: unknown): JsonRecord {
  if (!isJsonRecord(body)) return {};
  const level1 = isJsonRecord(body.data) ? body.data : body;
  return isJsonRecord(level1.data) ? level1.data : level1;
}

function isStrictlyInsideBackupRoot(targetPath: string): boolean {
  const resolvedRoot = path.resolve(BACKUP_ROOT);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

beforeAll(async () => {
  await waitForServer();
  adminCookie = await prepareAuthenticatedContext();
  expect(adminCookie.length, "admin session cookie must be non-empty").toBeGreaterThan(0);

  const authMe = await authGet("/api/auth", adminCookie, { skipTestSecret: true });
  expect(authMe.status, "GET /api/auth for admin").toBe(200);
  const userRecord = extractUserRecord(authMe.body);
  const rawTenant = userRecord.tenantId;
  if (typeof rawTenant === "string" && rawTenant.trim().length > 0) {
    adminTenantId = rawTenant.trim();
  }

  const seeded = await testingAction("seed", EDITOR_USER);
  expect(seeded?.success, `seed editor: ${JSON.stringify(seeded)}`).toBe(true);

  const editorLogin = await loginAs(EDITOR_USER.email, EDITOR_USER.password);
  expect(editorLogin.status, "editor login must succeed").toBe(200);
  expect(editorLogin.cookie, "editor session cookie").toMatch(/auth_sessions/i);
  editorCookie = editorLogin.cookie;
}, 180_000);

afterAll(async () => {
  for (const channelId of createdChannelIds) {
    try {
      await authJson("DELETE", `/api/content-sync/channels/${channelId}`, adminCookie);
    } catch {
      // catch-allow: best-effort channel cleanup before full DB reset
    }
  }

  // Delete only test-created backup directories strictly inside storage/backups.
  createdBackupPaths.add(path.join(BACKUP_ROOT, TEST_BACKUP_LABEL));
  for (const candidate of createdBackupPaths) {
    if (!isStrictlyInsideBackupRoot(candidate)) continue;
    try {
      await rm(path.resolve(candidate), { recursive: true, force: true });
    } catch {
      // catch-allow: backup directory may not exist if test failed before creation
    }
  }

  await cleanupTestDatabase();
});

describe("/api/backups/* security & validation", () => {
  const gatedRoutes: ReadonlyArray<{
    method: string;
    path: string;
    body?: Record<string, unknown>;
  }> = [
    { method: "GET", path: "/api/backups" },
    { method: "POST", path: "/api/backups/create", body: { includeMedia: false } },
    { method: "POST", path: "/api/backups/validate", body: { backupPath: "fake" } },
    {
      method: "POST",
      path: "/api/backups/restore",
      body: { backupPath: "fake.zip", confirmed: false },
    },
  ];

  it.each(gatedRoutes)(
    "rejects unauthenticated $method $path with 401 UNAUTHORIZED",
    async (tc) => {
      const res = await sendRaw(tc.method, tc.path, { body: tc.body });
      await expectErrorEnvelope(res, AUTH_REQUIRED, `unauth ${tc.method} ${tc.path}`);
    },
  );

  it.each(gatedRoutes)("denies editor $method $path with 403 FORBIDDEN", async (tc) => {
    const res = await sendRaw(tc.method, tc.path, { cookie: editorCookie, body: tc.body });
    await expectErrorEnvelope(res, FORBIDDEN, `editor ${tc.method} ${tc.path}`);
  });

  it("returns 400 MISSING_PARAM for admin POST /api/backups/validate with empty body", async () => {
    const res = await authJson("POST", "/api/backups/validate", adminCookie, {});
    expectHandlerError(res, 400, "MISSING_PARAM", "admin POST /api/backups/validate {}");
  });

  it("rejects path traversal on admin POST /api/backups/validate with valid=false", async () => {
    const res = await authJson("POST", "/api/backups/validate", adminCookie, {
      backupPath: "../../etc/passwd",
    });
    const serialized = JSON.stringify(res.body).slice(0, 400);
    // backup-service.validateBackup returns a BackupValidation object wrapped in successResponse(200)
    expect(res.status, `traversal validate body=${serialized}`).toBe(200);
    expect(isJsonRecord(res.body)).toBe(true);
    const body = res.body as JsonRecord;
    expect(body.success).toBe(true);
    expect(isJsonRecord(body.data)).toBe(true);
    const validation = body.data as JsonRecord;
    expect(validation.valid).toBe(false);
    expect(validation.manifest).toBeNull();
    expect(Array.isArray(validation.errors)).toBe(true);
    expect(validation.errors).toContain("Invalid backup path");
  });

  it("returns 400 CONFIRMATION_REQUIRED for admin POST /api/backups/restore when confirmed=false", async () => {
    const res = await authJson("POST", "/api/backups/restore", adminCookie, {
      backupPath: "fake.zip",
      confirmed: false,
    });
    expectHandlerError(
      res,
      400,
      "CONFIRMATION_REQUIRED",
      "admin POST /api/backups/restore confirmed=false",
    );
  });

  it("returns 404 JOB_NOT_FOUND for admin GET /api/backups/jobs/__nonexistent__", async () => {
    const res = await authGet("/api/backups/jobs/__nonexistent__", adminCookie, {
      skipTestSecret: true,
    });
    expectHandlerError(res, 404, "JOB_NOT_FOUND", "admin GET /api/backups/jobs/__nonexistent__");
  });

  it("allows admin POST /api/backups/create and returns backupPath + manifest", async () => {
    const res = await authJson("POST", "/api/backups/create", adminCookie, {
      label: TEST_BACKUP_LABEL,
      includeMedia: false,
      background: false,
    });
    const serialized = JSON.stringify(res.body).slice(0, 500);
    expect(res.status, `backup create body=${serialized}`).toBe(200);
    expect(isJsonRecord(res.body)).toBe(true);
    const body = res.body as JsonRecord;
    expect(body.success).toBe(true);
    expect(isJsonRecord(body.data)).toBe(true);
    const data = body.data as JsonRecord;

    const backupPath = typeof data.backupPath === "string" ? data.backupPath : "";
    expect(backupPath.length, "backupPath must be a non-empty string").toBeGreaterThan(0);
    expect(
      isStrictlyInsideBackupRoot(backupPath),
      `backupPath must stay within ${BACKUP_ROOT}: ${backupPath}`,
    ).toBe(true);
    createdBackupPaths.add(backupPath);

    expect(isJsonRecord(data.manifest), "manifest must be returned").toBe(true);
    const manifest = data.manifest as JsonRecord;
    expect(manifest.operationType).toBe("backup");
    expect(isJsonRecord(manifest.checksums), "manifest.checksums must be an object").toBe(true);
    expect(Object.keys(manifest.checksums as JsonRecord).length).toBeGreaterThan(0);
  });
});

describe("/api/content-sync/* security & channel lifecycle", () => {
  const gatedRoutes: ReadonlyArray<{
    method: string;
    path: string;
    body?: Record<string, unknown>;
  }> = [
    { method: "GET", path: "/api/content-sync/channels" },
    {
      method: "POST",
      path: "/api/content-sync/channels",
      body: {
        label: "Denied Channel",
        source: { tenantId: "global", label: "Source" },
        target: { tenantId: "global", label: "Target" },
        collections: ["pages"],
      },
    },
    { method: "POST", path: "/api/content-sync/plan", body: { channelId: "__nonexistent__" } },
    { method: "POST", path: "/api/content-sync/push", body: { channelId: "__nonexistent__" } },
  ];

  it.each(gatedRoutes)(
    "rejects unauthenticated $method $path with 401 UNAUTHORIZED",
    async (tc) => {
      const res = await sendRaw(tc.method, tc.path, { body: tc.body });
      await expectErrorEnvelope(res, AUTH_REQUIRED, `unauth ${tc.method} ${tc.path}`);
    },
  );

  it.each(gatedRoutes)("denies editor $method $path with 403 FORBIDDEN", async (tc) => {
    const res = await sendRaw(tc.method, tc.path, { cookie: editorCookie, body: tc.body });
    await expectErrorEnvelope(res, FORBIDDEN, `editor ${tc.method} ${tc.path}`);
  });

  it("returns 400 MISSING_PARAM for admin POST /api/content-sync/channels with empty body", async () => {
    const res = await authJson("POST", "/api/content-sync/channels", adminCookie, {});
    expectHandlerError(res, 400, "MISSING_PARAM", "admin POST /api/content-sync/channels {}");
  });

  it("completes same-tenant channel CRUD and rejects plan on disabled/unknown channels", async () => {
    const createRes = await authJson("POST", "/api/content-sync/channels", adminCookie, {
      label: `Sync Channel ${STAMP}`,
      source: { tenantId: adminTenantId, label: "Source Env" },
      target: { tenantId: adminTenantId, label: "Target Env" },
      collections: ["pages"],
      enabled: false,
    });
    const createSerialized = JSON.stringify(createRes.body).slice(0, 400);
    expect(createRes.status, `create channel body=${createSerialized}`).toBe(201);
    expect(isJsonRecord(createRes.body)).toBe(true);
    const createdBody = createRes.body as JsonRecord;
    expect(createdBody.success).toBe(true);
    expect(isJsonRecord(createdBody.data)).toBe(true);
    const createdChannel = createdBody.data as JsonRecord;
    const channelId = typeof createdChannel.channelId === "string" ? createdChannel.channelId : "";
    expect(channelId, "channelId must be returned").toMatch(/^sync_/);
    createdChannelIds.add(channelId);
    expect(createdChannel.enabled).toBe(false);

    // List contains created channel
    const listRes = await sendRaw("GET", "/api/content-sync/channels", { cookie: adminCookie });
    const listBody = await expectExactStatus(listRes, 200, "admin GET /api/content-sync/channels");
    expect(listBody.success).toBe(true);
    const listData = isJsonRecord(listBody.data) ? listBody.data : {};
    const channels = Array.isArray(listData.channels) ? listData.channels : [];
    const found = channels.some((entry) => isJsonRecord(entry) && entry.channelId === channelId);
    expect(found, `channel ${channelId} must appear in GET /api/content-sync/channels`).toBe(true);

    // Plan validation: missing channelId -> 400, unknown -> 404, disabled -> 400 CHANNEL_DISABLED
    const planMissing = await authJson("POST", "/api/content-sync/plan", adminCookie, {});
    expectHandlerError(planMissing, 400, "MISSING_PARAM", "admin POST /api/content-sync/plan {}");

    const planUnknown = await authJson("POST", "/api/content-sync/plan", adminCookie, {
      channelId: "__nonexistent__",
    });
    expectHandlerError(
      planUnknown,
      404,
      "NOT_FOUND",
      "admin POST /api/content-sync/plan unknown channelId",
    );

    const planDisabled = await authJson("POST", "/api/content-sync/plan", adminCookie, {
      channelId,
    });
    expectHandlerError(
      planDisabled,
      400,
      "CHANNEL_DISABLED",
      "admin POST /api/content-sync/plan disabled channel",
    );

    // Update channel label while keeping disabled
    const updatedLabel = `Sync Channel Updated ${STAMP}`;
    const patchRes = await authJson(
      "PATCH",
      `/api/content-sync/channels/${channelId}`,
      adminCookie,
      { label: updatedLabel, enabled: false },
    );
    const patchSerialized = JSON.stringify(patchRes.body).slice(0, 400);
    expect(patchRes.status, `patch channel body=${patchSerialized}`).toBe(200);
    expect(isJsonRecord(patchRes.body)).toBe(true);
    const patchBody = patchRes.body as JsonRecord;
    expect(patchBody.success).toBe(true);
    expect(isJsonRecord(patchBody.data)).toBe(true);
    expect((patchBody.data as JsonRecord).label).toBe(updatedLabel);

    // Delete created channel
    const deleteRes = await authJson(
      "DELETE",
      `/api/content-sync/channels/${channelId}`,
      adminCookie,
    );
    const deleteSerialized = JSON.stringify(deleteRes.body).slice(0, 400);
    expect(deleteRes.status, `delete channel body=${deleteSerialized}`).toBe(200);
    expect(isJsonRecord(deleteRes.body)).toBe(true);
    expect((deleteRes.body as JsonRecord).success).toBe(true);
    createdChannelIds.delete(channelId);
  });

  it("returns 404 NOT_FOUND when deleting a nonexistent channel", async () => {
    const res = await authJson("DELETE", "/api/content-sync/channels/__nonexistent__", adminCookie);
    expectHandlerError(
      res,
      404,
      "NOT_FOUND",
      "admin DELETE /api/content-sync/channels/__nonexistent__",
    );
  });

  it("returns 404 JOB_NOT_FOUND for admin GET /api/content-sync/jobs/__nonexistent__", async () => {
    const res = await authGet("/api/content-sync/jobs/__nonexistent__", adminCookie, {
      skipTestSecret: true,
    });
    expectHandlerError(
      res,
      404,
      "JOB_NOT_FOUND",
      "admin GET /api/content-sync/jobs/__nonexistent__",
    );
  });
});
