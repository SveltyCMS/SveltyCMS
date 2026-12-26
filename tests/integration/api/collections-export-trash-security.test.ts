/**
 * @file tests/integration/api/collections-export-trash-security.test.ts
 * @description Integration tests for collection export streaming, bulk delete RBAC,
 * trash administration RBAC, and cross-tenant trash isolation over real HTTP.
 *
 * Features:
 * - `GET /api/collections/:id/export` unauth (401) and admin `ndjson`, `csv`, `json` streams
 * - `DELETE /api/collections/:id/bulk` unauth (401), guest (403), editor permanent delete (403),
 *   and admin bulk soft delete verification
 * - `/api/trash` unauth (401), editor denial (403) on list/restore/empty, and cross-tenant
 *   isolation (editor `?tenantId=` 403; admin `?tenantId=other-tenant` returns `[]`)
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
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
  expectRecordArrayField,
  isJsonRecord,
  type JsonRecord,
} from "../helpers/negative-assertions";

const API = getApiBaseUrl();
const COLLECTION = "export_trash_security";
const OTHER_TENANT = "other-tenant-isolation";

const SCHEMA: JsonRecord = {
  _id: COLLECTION,
  name: COLLECTION,
  fields: [
    { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
    { db_fieldName: "content", label: "Content", widget: { Name: "Input" }, type: "string" },
  ],
};

const GUEST_USER = {
  email: "export-trash-guest@example.com",
  password: "GuestPass123!",
  username: "export_trash_guest",
  role: "guest",
} as const;

const EDITOR_USER = {
  email: "export-trash-editor@example.com",
  password: "EditorPass123!",
  username: "export_trash_editor",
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

function rowOf(body: JsonRecord): JsonRecord {
  const data = body.data;
  if (isJsonRecord(data)) {
    return isJsonRecord(data.data) ? data.data : data;
  }
  return body;
}

function listOf(body: JsonRecord): JsonRecord[] {
  const raw = body.data;
  const candidate = Array.isArray(raw)
    ? raw
    : isJsonRecord(raw) && Array.isArray(raw.data)
      ? raw.data
      : isJsonRecord(raw) && Array.isArray(raw.items)
        ? raw.items
        : [];
  return candidate.filter(isJsonRecord);
}

/**
 * Send an HTTP request without ever attaching `x-test-secret`, so the real
 * authentication and authorization pipeline runs for every test assertion.
 */
async function httpRequest(
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
  } = {},
): Promise<Response> {
  const method = (options.method ?? "GET").toUpperCase();
  const url =
    method === "GET"
      ? `${API}${path}${path.includes("?") ? "&" : "?"}_=${Date.now()}`
      : `${API}${path}`;

  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: API,
    "Cache-Control": "no-cache",
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  return safeFetch(url, {
    method,
    headers,
    skipTestSecret: true,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

describe("Collection export, bulk delete RBAC, and trash tenant isolation", () => {
  let adminCookie = "";
  let guestCookie = "";
  let editorCookie = "";
  let exportEntryId = "";
  let bulkEntryA = "";
  let bulkEntryB = "";
  let trashEntryId = "";
  const createdEntryIds: string[] = [];

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    expect(adminCookie.length).toBeGreaterThan(0);

    const provisioned = await testingAction("create-collection", { schema: SCHEMA });
    expect(provisioned?.success, JSON.stringify(provisioned)).toBe(true);

    const recompile = await httpRequest("/api/content-structure", {
      method: "POST",
      cookie: adminCookie,
      body: { action: "recompile" },
    });
    await expectExactStatus(recompile, 200, "recompile content structure");

    for (const account of [GUEST_USER, EDITOR_USER]) {
      const seeded = await testingAction("seed", {
        email: account.email,
        password: account.password,
        username: account.username,
        role: account.role,
      });
      expect(seeded?.success, `seed ${account.role}: ${JSON.stringify(seeded)}`).toBe(true);
    }

    const guestLogin = await loginAs(GUEST_USER.email, GUEST_USER.password);
    expect(guestLogin.status, "guest login").toBe(200);
    guestCookie = guestLogin.cookie;
    expect(guestCookie.length).toBeGreaterThan(0);

    const editorLogin = await loginAs(EDITOR_USER.email, EDITOR_USER.password);
    expect(editorLogin.status, "editor login").toBe(200);
    editorCookie = editorLogin.cookie;
    expect(editorCookie.length).toBeGreaterThan(0);

    const createSeedEntry = async (title: string, content: string, status: string) => {
      const res = await httpRequest(`/api/collections/${COLLECTION}`, {
        method: "POST",
        cookie: adminCookie,
        body: { title, content, status },
      });
      const body = await expectExactStatus(res, 201, `seed entry ${title}`);
      const id = String(rowOf(body)._id ?? "");
      expect(id.length).toBeGreaterThan(0);
      createdEntryIds.push(id);
      return id;
    };

    exportEntryId = await createSeedEntry("Export Alpha", "alpha-export-body", "publish");
    bulkEntryA = await createSeedEntry("Bulk Beta", "beta-bulk-body", "draft");
    bulkEntryB = await createSeedEntry("Bulk Gamma", "gamma-bulk-body", "draft");
    trashEntryId = await createSeedEntry("Trash Delta", "delta-trash-body", "draft");
  }, 180_000);

  afterAll(async () => {
    if (!adminCookie) return;
    for (const id of createdEntryIds) {
      await httpRequest(`/api/collections/${COLLECTION}/${id}?permanent=true`, {
        method: "DELETE",
        cookie: adminCookie,
      }).catch(() => undefined);
    }
  });

  describe("GET /api/collections/:id/export", () => {
    it("denies unauthenticated export with 401 UNAUTHORIZED", async () => {
      const res = await httpRequest(`/api/collections/${COLLECTION}/export?format=json`);
      await expectErrorEnvelope(res, AUTH_REQUIRED, "unauth GET export");
    });

    it("streams NDJSON export containing the seeded entry", async () => {
      const res = await httpRequest(`/api/collections/${COLLECTION}/export?format=ndjson`, {
        cookie: adminCookie,
      });
      expect(res.status, "ndjson export status").toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("application/x-ndjson");

      const text = await res.text();
      const lines = text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      expect(lines.length).toBeGreaterThan(0);
      const records = lines.map((line) => JSON.parse(line) as JsonRecord);
      expect(records.some((rec) => rec._id === exportEntryId && rec.title === "Export Alpha")).toBe(
        true,
      );
    });

    it("streams CSV export containing header and the seeded entry", async () => {
      const res = await httpRequest(`/api/collections/${COLLECTION}/export?format=csv`, {
        cookie: adminCookie,
      });
      expect(res.status, "csv export status").toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/csv");

      const text = await res.text();
      const lines = text.split("\n").filter((line) => line.length > 0);
      expect(lines.length).toBeGreaterThan(1);
      expect(lines[0]).toContain("_id");
      expect(lines[0]).toContain("title");
      expect(text).toContain(exportEntryId);
      expect(text).toContain("Export Alpha");
    });

    it("streams JSON export containing the seeded entry", async () => {
      const res = await httpRequest(`/api/collections/${COLLECTION}/export?format=json`, {
        cookie: adminCookie,
      });
      expect(res.status, "json export status").toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("application/json");

      const body = (await res.json()) as JsonRecord;
      expect(body.success).toBe(true);
      const records = expectRecordArrayField(body, "data", "json export");
      expect(records.some((rec) => rec._id === exportEntryId && rec.title === "Export Alpha")).toBe(
        true,
      );
    });
  });

  describe("DELETE /api/collections/:id/bulk", () => {
    it("denies unauthenticated bulk delete with 401 UNAUTHORIZED", async () => {
      const res = await httpRequest(`/api/collections/${COLLECTION}/bulk`, {
        method: "DELETE",
        body: { entryIds: [bulkEntryA] },
      });
      await expectErrorEnvelope(res, AUTH_REQUIRED, "unauth DELETE bulk");
    });

    it("denies guest bulk delete with 403 FORBIDDEN (lacks content:delete and collections:write)", async () => {
      const res = await httpRequest(`/api/collections/${COLLECTION}/bulk`, {
        method: "DELETE",
        cookie: guestCookie,
        body: { entryIds: [bulkEntryA] },
      });
      await expectErrorEnvelope(res, FORBIDDEN, "guest DELETE bulk");
    });

    it("denies permanent bulk delete by editor with 403 FORBIDDEN", async () => {
      // Note: In DEFAULT_ROLE_GRANTS, editor intentionally holds content:delete and
      // collections:create/update (aliased to collections:write) for soft deletes,
      // while permanent delete stays strictly admin-only (assertPermanentDeleteAllowed).
      const res = await httpRequest(`/api/collections/${COLLECTION}/bulk`, {
        method: "DELETE",
        cookie: editorCookie,
        body: { entryIds: [bulkEntryA], permanent: true },
      });
      await expectErrorEnvelope(
        res,
        {
          status: 403,
          code: "FORBIDDEN",
          message: "Permanent delete requires an administrator",
        },
        "editor permanent DELETE bulk",
      );
    });

    it("allows admin bulk delete and removes entries from collection listing", async () => {
      const deleted = await httpRequest(`/api/collections/${COLLECTION}/bulk`, {
        method: "DELETE",
        cookie: adminCookie,
        body: { entryIds: [bulkEntryA, bulkEntryB] },
      });
      const deletedBody = await expectExactStatus(deleted, 200, "admin DELETE bulk");
      expect(deletedBody.success).toBe(true);

      const listRes = await httpRequest(`/api/collections/${COLLECTION}`, {
        method: "GET",
        cookie: adminCookie,
      });
      const listBody = await expectExactStatus(listRes, 200, "verify bulk deleted entries removed");
      const remainingIds = listOf(listBody).map((item) => String(item._id ?? ""));
      expect(remainingIds).not.toContain(bulkEntryA);
      expect(remainingIds).not.toContain(bulkEntryB);
      expect(remainingIds).toContain(exportEntryId);
    });
  });

  describe("/api/trash RBAC and cross-tenant isolation", () => {
    beforeAll(async () => {
      // Soft-delete one entry so the admin's own tenant has a real item in Trash.
      const softDelete = await httpRequest(`/api/collections/${COLLECTION}/${trashEntryId}`, {
        method: "DELETE",
        cookie: adminCookie,
      });
      await expectExactStatus(softDelete, 200, "soft-delete entry for trash tests");
    });

    it("confirms admin sees the trashed item in their own tenant (positive control)", async () => {
      const res = await httpRequest("/api/trash", { cookie: adminCookie });
      const body = await expectExactStatus(res, 200, "admin GET /api/trash positive control");
      const items = expectRecordArrayField(body, "data", "admin GET /api/trash");
      expect(
        items.some((item) => item._id === trashEntryId && item.collectionId === COLLECTION),
      ).toBe(true);
    });

    it("denies unauthenticated trash requests with 401 UNAUTHORIZED", async () => {
      const listRes = await httpRequest("/api/trash");
      await expectErrorEnvelope(listRes, AUTH_REQUIRED, "unauth GET /api/trash");

      const restoreRes = await httpRequest("/api/trash/restore", {
        method: "POST",
        body: { collectionId: COLLECTION, entryId: trashEntryId },
      });
      await expectErrorEnvelope(restoreRes, AUTH_REQUIRED, "unauth POST /api/trash/restore");
    });

    it("denies editor on trash list, restore, and empty with 403 FORBIDDEN", async () => {
      const listRes = await httpRequest("/api/trash", { cookie: editorCookie });
      await expectErrorEnvelope(listRes, FORBIDDEN, "editor GET /api/trash");

      const restoreRes = await httpRequest("/api/trash/restore", {
        method: "POST",
        cookie: editorCookie,
        body: { collectionId: COLLECTION, entryId: trashEntryId },
      });
      await expectErrorEnvelope(restoreRes, FORBIDDEN, "editor POST /api/trash/restore");

      const emptyRes = await httpRequest("/api/trash/empty", {
        method: "POST",
        cookie: editorCookie,
        body: {},
      });
      await expectErrorEnvelope(emptyRes, FORBIDDEN, "editor POST /api/trash/empty");
    });

    it("enforces cross-tenant isolation on /api/trash", async () => {
      const editorCrossTenant = await httpRequest(
        `/api/trash?tenantId=${encodeURIComponent(OTHER_TENANT)}`,
        { cookie: editorCookie },
      );
      await expectErrorEnvelope(
        editorCrossTenant,
        {
          status: 403,
          code: "FORBIDDEN",
          message: /^Forbidden: (Role editor denied for trash|Cannot override tenantId)/,
        },
        "editor cross-tenant GET /api/trash",
      );

      // Admin querying another tenant must see an empty list even when own tenant has trash.
      const adminOtherTenant = await httpRequest(
        `/api/trash?tenantId=${encodeURIComponent(OTHER_TENANT)}`,
        { cookie: adminCookie },
      );
      const otherBody = await expectExactStatus(
        adminOtherTenant,
        200,
        "admin GET /api/trash?tenantId=other-tenant",
      );
      const otherItems = expectRecordArrayField(otherBody, "data", "other-tenant trash list");
      expect(otherItems).toEqual([]);

      // Own tenant's trashed item remains present.
      const ownTrash = await httpRequest("/api/trash", { cookie: adminCookie });
      const ownBody = await expectExactStatus(ownTrash, 200, "admin own tenant trash intact");
      const ownItems = expectRecordArrayField(ownBody, "data", "own tenant trash list");
      expect(
        ownItems.some((item) => item._id === trashEntryId && item.collectionId === COLLECTION),
      ).toBe(true);
    });
  });
});
