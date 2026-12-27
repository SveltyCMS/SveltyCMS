/**
 * @file tests/integration/api/drafts-security.test.ts
 * @description Integration tests for collection draft lifecycle, RBAC, author isolation,
 * and optimistic-lock conflict handling during publish promotion over real HTTP.
 *
 * Features:
 * - Real HTTP draft lifecycle: create new-entry draft, read, discard, unknown collection (404),
 *   and publish-promotion (`PATCH` with `status: "publish"` promotes staged draft and removes it)
 * - Drafts RBAC without `x-test-secret`: unauthenticated (401) and read-only guest (403 on write/delete)
 * - Author isolation: `editorB` cannot read or delete `editorA`'s staged draft
 * - Stale `If-Match` on publish promotion returns `409 VERSION_CONFLICT` with live entry and draft intact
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
  isJsonRecord,
  readJsonBody,
  type JsonRecord,
} from "../helpers/negative-assertions";

const API = getApiBaseUrl();
const COLLECTION = "drafts_security_contract";
const SCHEMA: JsonRecord = {
  _id: COLLECTION,
  name: COLLECTION,
  fields: [{ db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" }],
};

const GUEST_USER = {
  email: "drafts-sec-guest@example.com",
  password: "GuestPass123!",
  username: "drafts_guest",
  role: "guest",
} as const;

const EDITOR_A = {
  email: "drafts-sec-editor-a@example.com",
  password: "EditorAPass123!",
  username: "drafts_editor_a",
  role: "editor",
} as const;

const EDITOR_B = {
  email: "drafts-sec-editor-b@example.com",
  password: "EditorBPass123!",
  username: "drafts_editor_b",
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

/** Tiny pause so consecutive writes land on distinct `updatedAt` version tokens. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

function rowOf(body: JsonRecord): JsonRecord {
  const data = body.data;
  if (isJsonRecord(data)) {
    if ("_id" in data || "contentId" in data) return data;
    return isJsonRecord(data.data) ? data.data : data;
  }
  return body;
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
    headers?: Record<string, string>;
  } = {},
): Promise<{ response: Response; etag: string }> {
  const method = (options.method ?? "GET").toUpperCase();
  const url =
    method === "GET"
      ? `${API}${path}${path.includes("?") ? "&" : "?"}_=${Date.now()}`
      : `${API}${path}`;

  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: API,
    "Cache-Control": "no-cache",
    ...options.headers,
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const response = await safeFetch(url, {
    method,
    headers,
    skipTestSecret: true,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  return { response, etag: response.headers.get("etag") ?? "" };
}

describe("Drafts lifecycle, RBAC, author isolation, and publish-promotion locking", () => {
  let adminCookie = "";
  let guestCookie = "";
  let editorACookie = "";
  let editorBCookie = "";
  const createdEntryIds: string[] = [];

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    expect(adminCookie.length).toBeGreaterThan(0);

    const provisioned = await testingAction("create-collection", { schema: SCHEMA });
    expect(provisioned?.success, JSON.stringify(provisioned)).toBe(true);

    // Ensure the CMS content structure recognizes the newly provisioned collection.
    const recompile = await httpRequest("/api/content-structure", {
      method: "POST",
      cookie: adminCookie,
      body: { action: "recompile" },
    });
    await expectExactStatus(recompile.response, 200, "recompile content structure");

    for (const account of [GUEST_USER, EDITOR_A, EDITOR_B]) {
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

    const editorALogin = await loginAs(EDITOR_A.email, EDITOR_A.password);
    expect(editorALogin.status, "editorA login").toBe(200);
    editorACookie = editorALogin.cookie;
    expect(editorACookie.length).toBeGreaterThan(0);

    const editorBLogin = await loginAs(EDITOR_B.email, EDITOR_B.password);
    expect(editorBLogin.status, "editorB login").toBe(200);
    editorBCookie = editorBLogin.cookie;
    expect(editorBCookie.length).toBeGreaterThan(0);
  }, 180_000);

  afterAll(async () => {
    if (!adminCookie) return;
    for (const id of createdEntryIds) {
      await httpRequest(`/api/collections/${COLLECTION}/${id}/drafts`, {
        method: "DELETE",
        cookie: adminCookie,
      }).catch(() => undefined);
      await httpRequest(`/api/collections/${COLLECTION}/${id}?permanent=true`, {
        method: "DELETE",
        cookie: adminCookie,
      }).catch(() => undefined);
    }
  });

  async function createEntry(cookie: string, title: string, status = "draft"): Promise<string> {
    const { response } = await httpRequest(`/api/collections/${COLLECTION}`, {
      method: "POST",
      cookie,
      body: { title, status },
    });
    const body = await expectExactStatus(response, 201, `create entry ${title}`);
    const id = String(rowOf(body)._id ?? "");
    expect(id.length).toBeGreaterThan(0);
    createdEntryIds.push(id);
    return id;
  }

  describe("HTTP draft lifecycle", () => {
    it("creates, reads, and discards a new-entry draft", async () => {
      const created = await httpRequest(`/api/collections/${COLLECTION}/drafts`, {
        method: "POST",
        cookie: adminCookie,
        body: { data: { title: "half typed" } },
      });
      const createdBody = await expectExactStatus(created.response, 201, "create new-entry draft");
      const row = rowOf(createdBody);
      const draftId = String(row._id ?? "");
      expect(draftId.length).toBeGreaterThan(0);
      expect(row.contentId).toBe(draftId);
      expect(row.collectionId).toBe(COLLECTION);
      expect(row.version).toBe(1);
      expect(isJsonRecord(row.data) ? row.data.__draft : undefined).toEqual({ kind: "new" });

      const read = await httpRequest(`/api/collections/${COLLECTION}/drafts`, {
        method: "GET",
        cookie: adminCookie,
      });
      const readBody = await expectExactStatus(read.response, 200, "read new-entry draft");
      expect(rowOf(readBody)._id).toBe(draftId);

      const discarded = await httpRequest(`/api/collections/${COLLECTION}/drafts/${draftId}`, {
        method: "DELETE",
        cookie: adminCookie,
      });
      const discardedBody = await expectExactStatus(
        discarded.response,
        200,
        "discard new-entry draft",
      );
      expect(discardedBody.data).toEqual({ deletedCount: 1 });

      const empty = await httpRequest(`/api/collections/${COLLECTION}/drafts`, {
        method: "GET",
        cookie: adminCookie,
      });
      const emptyBody = await expectExactStatus(empty.response, 200, "verify draft removed");
      expect(emptyBody).toMatchObject({ success: true, data: null });
    });

    it("returns 404 for an unknown collection", async () => {
      const unknown = await httpRequest("/api/collections/not-a-collection/drafts", {
        method: "POST",
        cookie: adminCookie,
        body: { data: { title: "x" } },
      });
      await expectExactStatus(unknown.response, 404, "POST draft on unknown collection");
    });

    it("promotes the author's staged draft over form data on publish and deletes the draft", async () => {
      const entryId = await createEntry(adminCookie, "live title", "draft");

      const staged = await httpRequest(`/api/collections/${COLLECTION}/drafts`, {
        method: "POST",
        cookie: adminCookie,
        body: { entryId, data: { title: "staged title" } },
      });
      await expectExactStatus(staged.response, 201, "stage entry draft");

      const published = await httpRequest(`/api/collections/${COLLECTION}/${entryId}`, {
        method: "PATCH",
        cookie: adminCookie,
        body: { title: "form title", status: "publish" },
      });
      await expectExactStatus(published.response, 200, "publish with staged draft");

      const live = await httpRequest(`/api/collections/${COLLECTION}/${entryId}`, {
        method: "GET",
        cookie: adminCookie,
      });
      const liveBody = await expectExactStatus(live.response, 200, "read published entry");
      const liveRow = rowOf(liveBody);
      expect(liveRow.title).toBe("staged title");
      expect(liveRow.status).toBe("publish");

      const remaining = await httpRequest(`/api/collections/${COLLECTION}/${entryId}/drafts`, {
        method: "GET",
        cookie: adminCookie,
      });
      const remainingBody = await expectExactStatus(
        remaining.response,
        200,
        "verify staged draft deleted after publish",
      );
      expect(remainingBody).toMatchObject({ success: true, data: null });
    });
  });

  describe("Drafts RBAC", () => {
    it("denies unauthenticated GET, POST, and DELETE with 401 UNAUTHORIZED", async () => {
      const getRes = await httpRequest(`/api/collections/${COLLECTION}/drafts`);
      await expectErrorEnvelope(getRes.response, AUTH_REQUIRED, "unauth GET drafts");

      const postRes = await httpRequest(`/api/collections/${COLLECTION}/drafts`, {
        method: "POST",
        body: { data: { title: "anon" } },
      });
      await expectErrorEnvelope(postRes.response, AUTH_REQUIRED, "unauth POST drafts");

      const delRes = await httpRequest(`/api/collections/${COLLECTION}/drafts/nonexistent`, {
        method: "DELETE",
      });
      await expectErrorEnvelope(delRes.response, AUTH_REQUIRED, "unauth DELETE drafts");
    });

    it("denies read-only guest POST and DELETE on drafts with 403 FORBIDDEN", async () => {
      // Positive control: guest holds collections:read and can query drafts.
      const guestGet = await httpRequest(`/api/collections/${COLLECTION}/drafts`, {
        method: "GET",
        cookie: guestCookie,
      });
      await expectExactStatus(guestGet.response, 200, "guest GET drafts positive control");

      const guestPost = await httpRequest(`/api/collections/${COLLECTION}/drafts`, {
        method: "POST",
        cookie: guestCookie,
        body: { data: { title: "guest attempt" } },
      });
      await expectErrorEnvelope(guestPost.response, FORBIDDEN, "guest POST draft");

      const guestDelete = await httpRequest(`/api/collections/${COLLECTION}/drafts/some-draft-id`, {
        method: "DELETE",
        cookie: guestCookie,
      });
      await expectErrorEnvelope(guestDelete.response, FORBIDDEN, "guest DELETE draft");
    });
  });

  describe("Author isolation", () => {
    it("prevents editorB from reading or deleting editorA's draft", async () => {
      const entryId = await createEntry(editorACookie, "editor-a-live", "draft");

      const saved = await httpRequest(`/api/collections/${COLLECTION}/drafts`, {
        method: "POST",
        cookie: editorACookie,
        body: { entryId, data: { title: "editor-a-private-draft" } },
      });
      const savedBody = await expectExactStatus(saved.response, 201, "editorA save draft");
      const editorADraftId = String(rowOf(savedBody)._id ?? "");
      expect(editorADraftId.length).toBeGreaterThan(0);

      // Positive control: editorA can read their own staged draft.
      const ownerRead = await httpRequest(`/api/collections/${COLLECTION}/${entryId}/drafts`, {
        method: "GET",
        cookie: editorACookie,
      });
      const ownerReadBody = await expectExactStatus(
        ownerRead.response,
        200,
        "editorA GET own draft",
      );
      expect(rowOf(ownerReadBody)._id).toBe(editorADraftId);

      // editorB cannot see editorA's draft via either draft route.
      const otherReadPath = await httpRequest(`/api/collections/${COLLECTION}/${entryId}/drafts`, {
        method: "GET",
        cookie: editorBCookie,
      });
      const otherReadPathBody = await expectExactStatus(
        otherReadPath.response,
        200,
        "editorB GET entry drafts path",
      );
      expect(otherReadPathBody).toMatchObject({ success: true, data: null });

      const otherReadQuery = await httpRequest(
        `/api/collections/${COLLECTION}/drafts?entryId=${encodeURIComponent(entryId)}`,
        { method: "GET", cookie: editorBCookie },
      );
      const otherReadQueryBody = await expectExactStatus(
        otherReadQuery.response,
        200,
        "editorB GET drafts query",
      );
      expect(otherReadQueryBody).toMatchObject({ success: true, data: null });

      // editorB cannot delete editorA's draft by id (404 avoids disclosing draft ids).
      const otherDeleteById = await httpRequest(
        `/api/collections/${COLLECTION}/drafts/${editorADraftId}`,
        { method: "DELETE", cookie: editorBCookie },
      );
      await expectErrorEnvelope(
        otherDeleteById.response,
        { status: 404, code: "NOT_FOUND" },
        "editorB DELETE editorA draft by id",
      );

      // editorB cannot discard editorA's drafts via the entry-scoped route.
      const otherDeleteByEntry = await httpRequest(
        `/api/collections/${COLLECTION}/${entryId}/drafts`,
        { method: "DELETE", cookie: editorBCookie },
      );
      const otherDeleteByEntryBody = await expectExactStatus(
        otherDeleteByEntry.response,
        200,
        "editorB DELETE entry drafts",
      );
      expect(otherDeleteByEntryBody.data).toEqual({ deletedCount: 0 });

      // Confirm editorA's draft is still intact.
      const ownerVerify = await httpRequest(`/api/collections/${COLLECTION}/${entryId}/drafts`, {
        method: "GET",
        cookie: editorACookie,
      });
      const ownerVerifyBody = await expectExactStatus(
        ownerVerify.response,
        200,
        "editorA draft remains intact",
      );
      expect(rowOf(ownerVerifyBody)._id).toBe(editorADraftId);

      // Clean up editorA's draft as the owning author.
      await httpRequest(`/api/collections/${COLLECTION}/drafts/${editorADraftId}`, {
        method: "DELETE",
        cookie: editorACookie,
      });
    });
  });

  describe("Optimistic locking on draft-promotion publish", () => {
    it("returns 409 VERSION_CONFLICT on stale If-Match and preserves live entry and draft", async () => {
      const entryId = await createEntry(adminCookie, "lock-v1", "draft");
      const initial = await httpRequest(`/api/collections/${COLLECTION}/${entryId}`, {
        method: "GET",
        cookie: adminCookie,
      });
      expect(initial.response.status).toBe(200);
      expect(initial.etag.length).toBeGreaterThan(0);

      // Advance the live entry's version token.
      await tick();
      const updated = await httpRequest(`/api/collections/${COLLECTION}/${entryId}`, {
        method: "PATCH",
        cookie: adminCookie,
        body: { title: "lock-v2" },
      });
      await expectExactStatus(updated.response, 200, "advance live entry version");

      // Stage a draft that would otherwise be promoted on publish.
      const staged = await httpRequest(`/api/collections/${COLLECTION}/drafts`, {
        method: "POST",
        cookie: adminCookie,
        body: { entryId, data: { title: "staged-conflict" } },
      });
      const stagedBody = await expectExactStatus(
        staged.response,
        201,
        "stage draft before conflict",
      );
      const stagedDraftId = String(rowOf(stagedBody)._id ?? "");
      expect(stagedDraftId.length).toBeGreaterThan(0);

      // Publish with the stale ETag: promotion must reject with 409 VERSION_CONFLICT.
      await tick();
      const conflict = await httpRequest(`/api/collections/${COLLECTION}/${entryId}`, {
        method: "PATCH",
        cookie: adminCookie,
        headers: { "If-Match": initial.etag },
        body: { title: "form-conflict", status: "publish" },
      });
      const conflictBody = await readJsonBody(conflict.response);
      expect(
        conflict.response.status,
        `expected 409 VERSION_CONFLICT, got ${conflict.response.status}; body=${JSON.stringify(conflictBody).slice(0, 400)}`,
      ).toBe(409);
      expect(conflictBody.code).toBe("VERSION_CONFLICT");
      const details = isJsonRecord(conflictBody.details) ? conflictBody.details : {};
      expect(details.currentVersion).toBeTruthy();

      // Live entry remains untouched at v2 (draft status).
      const liveAfter = await httpRequest(`/api/collections/${COLLECTION}/${entryId}`, {
        method: "GET",
        cookie: adminCookie,
      });
      const liveAfterBody = await expectExactStatus(
        liveAfter.response,
        200,
        "read live entry after conflict",
      );
      const liveAfterRow = rowOf(liveAfterBody);
      expect(liveAfterRow.title).toBe("lock-v2");
      expect(liveAfterRow.status).toBe("draft");

      // Staged draft must survive the aborted promotion transaction.
      const draftAfter = await httpRequest(`/api/collections/${COLLECTION}/${entryId}/drafts`, {
        method: "GET",
        cookie: adminCookie,
      });
      const draftAfterBody = await expectExactStatus(
        draftAfter.response,
        200,
        "staged draft persists after 409",
      );
      expect(rowOf(draftAfterBody)._id).toBe(stagedDraftId);
    });
  });
});
