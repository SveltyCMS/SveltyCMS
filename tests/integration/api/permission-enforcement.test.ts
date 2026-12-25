/**
 * @file tests/integration/api/permission-enforcement.test.ts
 * @description Integration tests verifying that removing granular permissions from a role
 * actually blocks the corresponding API actions over real HTTP and persists to the database.
 *
 * Features:
 * - Seeds a real collection so collection-write probes never fall back to 404
 * - Exercises the real authorization pipeline (`skipTestSecret: true` + real session cookies)
 * - Verifies `collections:write` (plus aliases and `collection:*`) grant/removal on `POST /api/collections/:id`
 * - Verifies `media:write` grant/removal on `POST /api/media/upload` with a real 1×1 PNG FormData upload
 * - Verifies removed write grants persist in the DB via `/api/testing` `get-role` across fresh logins
 * - Restores the built-in `editor` role snapshot in `afterEach`/`afterAll` and cleans up created records
 *
 * ### Why the built-in editor role
 * `handle-api-requests` allows `/api/*` by role id (`api-permissions.ts` allowlist).
 * A synthetic role is denied every API route before the capability gate runs, so API
 * capability-removal probes mutate the built-in `editor` role and restore its exact
 * snapshot in `afterEach` and `afterAll`.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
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

const API = getApiBaseUrl();
const EDITOR_ROLE_ID = "editor";
const COLLECTION = "permission_enforcement_contract";
const STAMP = Date.now().toString(36).slice(-6);

const SCHEMA: JsonRecord = {
  _id: COLLECTION,
  name: COLLECTION,
  fields: [{ db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" }],
};

const TEST_USER = {
  email: "perm-enforcement-editor@example.com",
  password: "PermissionTest123!",
  username: "perm_enforcement_editor",
  role: EDITOR_ROLE_ID,
} as const;

/**
 * Grants needed to create entries through `/api/collections/:id`.
 * The dispatcher gate requires canonical `collections:write`; handlers and
 * field guards additionally check the singular `collection:*` ids.
 */
const ENTRY_WRITE_GRANTS = [
  "collections:read",
  "collections:write",
  "collection:read",
  "collection:write",
] as const;

/**
 * Write capabilities that must be stripped together.
 * `collections:create/update/delete` alias `collections:write` (same 64-bit bit),
 * so removing only the canonical id would leave write access enabled.
 */
const WRITE_GRANTS = new Set<string>([
  "collections:write",
  "collections:create",
  "collections:update",
  "collections:delete",
  "collection:write",
  "collection:create",
  "collection:update",
  "media:write",
]);

const FORBIDDEN = {
  status: 403,
  code: "FORBIDDEN",
} as const;

// Minimal valid 1×1 PNG image (68 bytes).
const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

interface RoleResponse {
  success?: boolean;
  role?: { permissions?: unknown };
  message?: string;
}

interface UploadEntry {
  fileName?: string;
  success?: boolean;
  data?: { _id?: string; id?: string };
  message?: string;
}

function mergeGrants(base: readonly string[], extras: readonly string[]): string[] {
  return Array.from(new Set([...base, ...extras]));
}

function rowOf(body: JsonRecord): JsonRecord {
  const data = body.data;
  if (isJsonRecord(data)) {
    if ("_id" in data || "id" in data) return data;
    return isJsonRecord(data.data) ? data.data : data;
  }
  return body;
}

async function readRolePermissions(roleId: string): Promise<string[]> {
  const res = (await testingAction("get-role", { id: roleId })) as RoleResponse;
  expect(res.success, `get-role ${roleId}: ${res.message ?? ""}`).toBe(true);
  const perms = res.role?.permissions;
  return Array.isArray(perms) ? perms.filter((p): p is string => typeof p === "string") : [];
}

async function setRolePermissions(roleId: string, permissions: string[]): Promise<void> {
  const res = (await testingAction("update", {
    collectionId: "roles",
    id: roleId,
    data: { permissions, isAdmin: false },
  })) as { success?: boolean; message?: string };
  expect(res.success, `update role ${roleId}: ${res.message ?? ""}`).toBe(true);
}

/**
 * Send a JSON HTTP request without ever attaching `x-test-secret`, so the real
 * authentication and authorization pipeline runs on every RBAC probe.
 */
async function httpJson(
  path: string,
  options: { method?: string; cookie?: string; body?: unknown } = {},
): Promise<Response> {
  const method = (options.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: API,
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  return safeFetch(`${API}${path}`, {
    method,
    headers,
    skipTestSecret: true,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

async function uploadValidPng(cookie: string, filename: string): Promise<Response> {
  const form = new FormData();
  form.append("files", new Blob([new Uint8Array(VALID_PNG)], { type: "image/png" }), filename);
  return safeFetch(`${API}/api/media/upload`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: API },
    skipTestSecret: true,
    body: form,
  });
}

let adminCookie = "";
let editorPermissions: string[] = [];
const createdEntryIds: string[] = [];
const createdMediaIds: string[] = [];

function editorReadOnlyGrants(): string[] {
  return editorPermissions.filter((permission) => !WRITE_GRANTS.has(permission));
}

async function loginEditor(): Promise<string> {
  const session = await loginAs(TEST_USER.email, TEST_USER.password);
  expect(session.status, "editor login").toBe(200);
  expect(session.cookie.length, "editor session cookie").toBeGreaterThan(0);
  return session.cookie;
}

afterAll(async () => {
  if (editorPermissions.length > 0) {
    try {
      await setRolePermissions(EDITOR_ROLE_ID, editorPermissions);
    } catch {
      // catch-allow: best-effort role restore before full DB reset
    }
  }
  if (adminCookie) {
    for (const id of createdEntryIds) {
      await httpJson(`/api/collections/${COLLECTION}/${id}?permanent=true`, {
        method: "DELETE",
        cookie: adminCookie,
      }).catch(() => undefined);
    }
    for (const id of createdMediaIds) {
      await httpJson(`/api/media/${id}`, {
        method: "DELETE",
        cookie: adminCookie,
      }).catch(() => undefined);
    }
  }
  await cleanupTestDatabase();
});

describe("Permission Enforcement (integration, real auth pipeline)", () => {
  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    expect(adminCookie.length).toBeGreaterThan(0);

    const provisioned = (await testingAction("create-collection", {
      schema: SCHEMA,
    })) as { success?: boolean };
    expect(provisioned.success, `create-collection ${COLLECTION}`).toBe(true);

    const recompile = await httpJson("/api/content-structure", {
      method: "POST",
      cookie: adminCookie,
      body: { action: "recompile" },
    });
    await expectExactStatus(recompile, 200, "recompile content structure");

    editorPermissions = await readRolePermissions(EDITOR_ROLE_ID);
    expect(editorPermissions.length, "editor role must be seeded with grants").toBeGreaterThan(0);

    const prepared = (await testingAction("prepare-test-user", {
      email: TEST_USER.email,
      password: TEST_USER.password,
      username: TEST_USER.username,
      role: EDITOR_ROLE_ID,
    })) as { success?: boolean; message?: string };
    expect(prepared.success, `prepare-test-user: ${prepared.message ?? ""}`).toBe(true);
  }, 180_000);

  afterEach(async () => {
    if (editorPermissions.length > 0) {
      await setRolePermissions(EDITOR_ROLE_ID, editorPermissions);
    }
  });

  it("blocks POST /api/collections/:id with 403 FORBIDDEN after removing write grants", async () => {
    // Phase 1: Editor with canonical + singular write grants can create an entry (201).
    await setRolePermissions(EDITOR_ROLE_ID, mergeGrants(editorPermissions, ENTRY_WRITE_GRANTS));
    const writerCookie = await loginEditor();

    const createdRes = await httpJson(`/api/collections/${COLLECTION}`, {
      method: "POST",
      cookie: writerCookie,
      body: { title: `perm-allowed-${STAMP}`, status: "draft" },
    });
    const createdBody = await expectExactStatus(createdRes, 201, "editor create with write grants");
    const createdId = String(rowOf(createdBody)._id ?? rowOf(createdBody).id ?? "");
    expect(createdId.length, "created entry id").toBeGreaterThan(0);
    createdEntryIds.push(createdId);

    // Phase 2: Strip canonical and aliased write grants, then re-login for a fresh session.
    await setRolePermissions(EDITOR_ROLE_ID, editorReadOnlyGrants());
    const readOnlyCookie = await loginEditor();

    const blockedRes = await httpJson(`/api/collections/${COLLECTION}`, {
      method: "POST",
      cookie: readOnlyCookie,
      body: { title: `perm-blocked-${STAMP}`, status: "draft" },
    });
    await expectErrorEnvelope(blockedRes, FORBIDDEN, "editor create without write grants");
  });

  it("blocks POST /api/media/upload with 403 FORBIDDEN after removing media:write", async () => {
    // Phase 1: Editor with media:read + media:write uploads a valid 1×1 PNG (200).
    await setRolePermissions(
      EDITOR_ROLE_ID,
      mergeGrants(editorPermissions, ["media:read", "media:write"]),
    );
    const uploaderCookie = await loginEditor();

    const uploadRes = await uploadValidPng(uploaderCookie, `perm-allowed-${STAMP}.png`);
    const uploadBody = await expectExactStatus(uploadRes, 200, "editor upload with media:write");
    expect(uploadBody.success).toBe(true);
    const entries = Array.isArray(uploadBody.data) ? (uploadBody.data as UploadEntry[]) : [];
    const uploaded = entries[0];
    expect(uploaded?.success, JSON.stringify(uploaded)).toBe(true);
    const mediaId = String(uploaded?.data?._id ?? uploaded?.data?.id ?? "");
    expect(mediaId.length, "uploaded media id").toBeGreaterThan(0);
    createdMediaIds.push(mediaId);

    // Phase 2: Remove media:write, re-login, and confirm upload is rejected with 403.
    await setRolePermissions(EDITOR_ROLE_ID, editorReadOnlyGrants());
    const readOnlyCookie = await loginEditor();

    const blockedRes = await uploadValidPng(readOnlyCookie, `perm-blocked-${STAMP}.png`);
    await expectErrorEnvelope(blockedRes, FORBIDDEN, "editor upload without media:write");
  });

  it("persists removed write grants in the database across a fresh login", async () => {
    const readOnlyGrants = editorReadOnlyGrants();
    await setRolePermissions(EDITOR_ROLE_ID, readOnlyGrants);

    const persisted = await readRolePermissions(EDITOR_ROLE_ID);
    const remainingWriteGrants = persisted.filter((permission) => WRITE_GRANTS.has(permission));
    expect(remainingWriteGrants, "removed write grants must not remain in DB").toEqual([]);

    const freshCookie = await loginEditor();
    const blockedRes = await httpJson(`/api/collections/${COLLECTION}`, {
      method: "POST",
      cookie: freshCookie,
      body: { title: `perm-persisted-block-${STAMP}`, status: "draft" },
    });
    await expectErrorEnvelope(blockedRes, FORBIDDEN, "editor create after persisted grant removal");
  });
});
