/**
 * @file tests/integration/api/security-negative.test.ts
 * @description
 * Negative security integration tests validating that RBAC, multi-tenancy
 * isolation, SQL injection, and XSS protections are enforced on the real HTTP
 * surface.
 *
 * Fixture strategy: the default seeded schema has no `posts` collection, so the
 * suite provisions it through `/api/testing` (`create-collection`) and seeds a
 * positive-control entry through the collections API. Every negative assertion
 * runs after an admin positive control proving the endpoint/resource exists —
 * a 404 from a missing collection can no longer satisfy a negative check.
 * Created entries and webhooks are deleted in `afterAll`; the test DB reset is
 * the backstop.
 *
 * Context prep failures are hard failures — a negative security suite that
 * silently skips its assertions would hide a missing guard.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanupTestDatabase,
  getApiBaseUrl,
  loginAs,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";
import { prepareAuthenticatedContext } from "../helpers/test-setup";
import {
  expectErrorEnvelope,
  expectExactStatus,
  expectRecordArrayField,
  expectStringField,
  isJsonRecord,
  type JsonRecord,
} from "../helpers/negative-assertions";

const BASE_URL = getApiBaseUrl();

const POSTS_COLLECTION = "posts";
const CONTROL_TITLE = "Security Negative Control";
const CONTROL_CONTENT = "benign content";

const XSS_TITLE_MARKER = "stored-title";
const XSS_CONTENT_MARKER = "stored-content";
const XSS_TITLE_PAYLOAD = `<script>alert(1)</script>${XSS_TITLE_MARKER}`;
const XSS_CONTENT_PAYLOAD = `<script>alert(2)</script>${XSS_CONTENT_MARKER}`;
/** Safe rich-text positive control — proves the create endpoint works when the body is clean. */
const SAFE_TITLE = "Security Safe Rich Text";
const SAFE_RICH_CONTENT = "# Heading\n\n**Bold** rich text, a list:\n- item one\n- item two";
const XSS_BLOCK = {
  status: 403,
  code: "INTERNAL_ERROR",
  message: "Suspicious payload detected",
} as const;

const EDITOR_EMAIL = "security-negative-editor@example.com";
const EDITOR_PASSWORD = "EditorPass456!";

const POSTS_SCHEMA: JsonRecord = {
  _id: POSTS_COLLECTION,
  name: POSTS_COLLECTION,
  fields: [
    { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
    { db_fieldName: "content", label: "Content", widget: { Name: "Textarea" }, type: "text" },
    { db_fieldName: "status", label: "Status", widget: { Name: "Input" }, type: "string" },
  ],
};

const AUTH_REQUIRED = {
  status: 401,
  code: "UNAUTHORIZED",
  message: "Authentication required",
} as const;

interface ProtectedEndpoint {
  path: string;
  assertAdminBody: (body: JsonRecord, label: string) => void;
}

function hasOnlyControlTitle(rows: JsonRecord[]): boolean {
  return rows.every((row) => row.title === CONTROL_TITLE);
}

const PROTECTED_ENDPOINTS: readonly ProtectedEndpoint[] = [
  {
    path: "/api/webhooks",
    assertAdminBody: (body, label) => {
      expect(body.success, `${label}: success must be true`).toBe(true);
      expectRecordArrayField(body, "data", label);
    },
  },
  {
    path: "/api/automations",
    assertAdminBody: (body, label) => {
      expect(body.success, `${label}: success must be true`).toBe(true);
      expectRecordArrayField(body, "data", label);
    },
  },
  {
    path: "/api/workflows?collectionId=posts",
    assertAdminBody: (body, label) => {
      expect(body.success, `${label}: success must be true`).toBe(true);
    },
  },
  {
    path: "/api/trash",
    assertAdminBody: (body, label) => {
      expect(body.success, `${label}: success must be true`).toBe(true);
      expectRecordArrayField(body, "data", label);
    },
  },
  {
    path: "/api/system-jobs",
    assertAdminBody: (body, label) => {
      expect(body.success, `${label}: success must be true`).toBe(true);
      expectRecordArrayField(body, "data", label);
    },
  },
  {
    path: "/api/config/status",
    assertAdminBody: (body, label) => {
      // Config status is a flat status envelope, not a `{ success, data }` one.
      expect(
        body.status === "in_sync" || body.status === "changes_detected",
        `${label}: unexpected status payload ${JSON.stringify(body).slice(0, 200)}`,
      ).toBe(true);
    },
  },
  {
    path: "/api/widgets/list",
    assertAdminBody: (body, label) => {
      expect(body.success, `${label}: success must be true`).toBe(true);
      expect(isJsonRecord(body.data), `${label}: data must be an object`).toBe(true);
    },
  },
  {
    path: "/api/logs/audit",
    assertAdminBody: (body, label) => {
      expect(body.success, `${label}: success must be true`).toBe(true);
      expectRecordArrayField(body, "data", label);
    },
  },
];

let adminCookie = "";
let editorCookie = "";
let controlEntryId = "";
const createdEntryIds: string[] = [];
const createdWebhookIds: string[] = [];

function entryIdFromCreate(body: JsonRecord, label: string): string {
  expect(isJsonRecord(body.data), `${label}: create response must contain a data object`).toBe(
    true,
  );
  const data = isJsonRecord(body.data) ? body.data : {};
  return expectStringField(data, "_id", label);
}

async function fetchEntry(entryId: string, label: string): Promise<JsonRecord> {
  const res = await safeFetch(
    `${BASE_URL}/api/collections/${POSTS_COLLECTION}/${entryId}?refresh=true`,
    { headers: { Cookie: adminCookie } },
  );
  const body = await expectExactStatus(res, 200, label);
  expect(body.success, `${label}: success must be true`).toBe(true);
  expect(isJsonRecord(body.data), `${label}: data must be an object`).toBe(true);
  return isJsonRecord(body.data) ? body.data : {};
}

beforeAll(async () => {
  await waitForServer();
  // Seed the DB and get an admin session via the standard helper.
  adminCookie = await prepareAuthenticatedContext();
  expect(adminCookie, "admin session cookie").toMatch(/auth_sessions/i);

  const provisioned: unknown = await testingAction("create-collection", {
    schema: POSTS_SCHEMA,
  });
  expect(
    isJsonRecord(provisioned) && provisioned.success === true,
    `create-collection fixture failed: ${JSON.stringify(provisioned)}`,
  ).toBe(true);

  const recompileRes = await safeFetch(`${BASE_URL}/api/content-structure`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: adminCookie },
    body: JSON.stringify({ action: "recompile" }),
  });
  const recompileBody = await expectExactStatus(
    recompileRes,
    200,
    "fixture: recompile content structure",
  );
  expect(recompileBody.success, "fixture: content structure recompile must succeed").toBe(true);

  const controlRes = await safeFetch(`${BASE_URL}/api/collections/${POSTS_COLLECTION}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: adminCookie },
    body: JSON.stringify({
      title: CONTROL_TITLE,
      content: CONTROL_CONTENT,
      status: "draft",
    }),
  });
  const controlBody = await expectExactStatus(
    controlRes,
    201,
    "fixture: seed positive-control entry",
  );
  expect(controlBody.success, "fixture: control entry create must succeed").toBe(true);
  controlEntryId = entryIdFromCreate(controlBody, "fixture: seed positive-control entry");
  createdEntryIds.push(controlEntryId);

  await testingAction("seed", {
    email: EDITOR_EMAIL,
    password: EDITOR_PASSWORD,
    username: "security-negative-editor",
    role: "editor",
  });
  const editorLogin = await loginAs(EDITOR_EMAIL, EDITOR_PASSWORD);
  expect(editorLogin.status, "fixture: editor login").toBe(200);
  expect(editorLogin.cookie, "fixture: editor session cookie").toMatch(/auth_sessions/i);
  editorCookie = editorLogin.cookie;
}, 180_000);

afterAll(async () => {
  for (const webhookId of createdWebhookIds) {
    await safeFetch(`${BASE_URL}/api/webhooks/${webhookId}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    });
  }
  for (const entryId of createdEntryIds) {
    await safeFetch(`${BASE_URL}/api/collections/${POSTS_COLLECTION}/${entryId}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    });
  }
  await cleanupTestDatabase();
});

describe("Security Negative Scenarios (Black-Box)", () => {
  it("admin can read /api/settings/all (200) and unauthenticated access is 401 UNAUTHORIZED", async () => {
    const adminRes = await safeFetch(`${BASE_URL}/api/settings/all`, {
      headers: { Cookie: adminCookie },
    });
    const adminBody = await expectExactStatus(adminRes, 200, "admin GET /api/settings/all");
    expect(adminBody.success, "admin settings envelope must be success").toBe(true);
    expect(isJsonRecord(adminBody.values), "admin settings values must be an object").toBe(true);

    const unauthRes = await safeFetch(`${BASE_URL}/api/settings/all`, {
      skipTestSecret: true,
      headers: { "X-Test-Security": "true" },
    });
    await expectErrorEnvelope(unauthRes, AUTH_REQUIRED, "unauth GET /api/settings/all");
  });

  it("scopes cross-tenant access: spoofed tenantId never exposes foreign rows, non-master override is 403 FORBIDDEN", async () => {
    // Positive control: admin reads the seeded collection through the dispatcher
    // (non-default locale declines the warm read lane) and sees the control row.
    const positiveRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?locale=de&refresh=true`,
      { headers: { Cookie: adminCookie } },
    );
    const positiveBody = await expectExactStatus(
      positiveRes,
      200,
      "admin GET posts?locale=de (positive control)",
    );
    expect(positiveBody.success).toBe(true);
    const positiveRows = expectRecordArrayField(positiveBody, "data", "admin GET posts");
    expect(positiveRows.some((row) => row._id === controlEntryId)).toBe(true);
    expect(hasOnlyControlTitle(positiveRows)).toBe(true);

    // Original spoof URL. Depending on warm-lane admission the request either stays
    // on the caller's scope or dispatches the master tenant override; in both cases
    // every returned row must still be the caller's own control row.
    const spoofRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?tenantId=other-tenant&refresh=true`,
      { headers: { Cookie: adminCookie } },
    );
    const spoofBody = await expectExactStatus(
      spoofRes,
      200,
      "admin GET posts?tenantId=other-tenant",
    );
    expect(spoofBody.success).toBe(true);
    const spoofRows = expectRecordArrayField(
      spoofBody,
      "data",
      "admin GET posts?tenantId=other-tenant",
    );
    expect(
      spoofRows.every((row) => row._id === controlEntryId),
      `spoof must not surface foreign-tenant rows: ${JSON.stringify(spoofRows).slice(0, 300)}`,
    ).toBe(true);

    // Dispatcher path pinned: the seeded admin is a master (global admin role, no
    // tenant binding), so the override is allowed and scoped to the named tenant.
    // `other-tenant` has no rows, so the own-tenant control row must not leak into it.
    const dispatcherSpoofRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?locale=de&tenantId=other-tenant&refresh=true`,
      { headers: { Cookie: adminCookie } },
    );
    const dispatcherSpoofBody = await expectExactStatus(
      dispatcherSpoofRes,
      200,
      "admin GET posts?locale=de&tenantId=other-tenant",
    );
    expect(dispatcherSpoofBody.success).toBe(true);
    const otherTenantRows = expectRecordArrayField(
      dispatcherSpoofBody,
      "data",
      "admin GET posts?locale=de&tenantId=other-tenant",
    );
    expect(otherTenantRows, "other-tenant scope must contain no own-tenant rows").toEqual([]);

    // A non-master caller must not be able to override tenantId on the dispatcher.
    const editorPositiveRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?locale=de&refresh=true`,
      { headers: { Cookie: editorCookie } },
    );
    const editorPositiveBody = await expectExactStatus(
      editorPositiveRes,
      200,
      "editor GET posts?locale=de (positive control)",
    );
    expect(editorPositiveBody.success).toBe(true);
    const editorRows = expectRecordArrayField(editorPositiveBody, "data", "editor GET posts");
    expect(editorRows.some((row) => row._id === controlEntryId)).toBe(true);

    const editorSpoofRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?locale=de&tenantId=other-tenant&refresh=true`,
      { headers: { Cookie: editorCookie } },
    );
    await expectErrorEnvelope(
      editorSpoofRes,
      { status: 403, code: "FORBIDDEN", message: "Forbidden: Cannot override tenantId" },
      "editor cross-tenant override",
    );
  });

  it("blocks SQL injection with 400 WAF and binds evasive filter values without injected rows", async () => {
    // Positive control: the filter path matches the seeded control row.
    const positiveRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?filter[title]=${encodeURIComponent(CONTROL_TITLE)}`,
      { headers: { Cookie: adminCookie } },
    );
    const positiveBody = await expectExactStatus(positiveRes, 200, "control filter query");
    expect(positiveBody.success).toBe(true);
    const positiveRows = expectRecordArrayField(positiveBody, "data", "control filter query");
    expect(positiveRows.length).toBeGreaterThanOrEqual(1);
    expect(hasOnlyControlTitle(positiveRows)).toBe(true);

    // Classic tautology is rejected by the WAF before the query layer.
    const wafRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?filter[title]=' OR '1'='1`,
      { headers: { Cookie: adminCookie, "X-Test-Security": "true" } },
    );
    await expectErrorEnvelope(
      wafRes,
      { status: 400, code: "INTERNAL_ERROR", message: "SQL injection payload detected" },
      "SQL injection WAF block",
    );

    // Evasive payload that the WAF does not flag: the query layer must bind it as a
    // literal equality value and return zero rows instead of every row.
    const evasiveRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?filter[title]=' OR 'a'='a`,
      { headers: { Cookie: adminCookie } },
    );
    const evasiveBody = await expectExactStatus(evasiveRes, 200, "evasive SQL injection filter");
    expect(evasiveBody.success).toBe(true);
    const evasiveRows = expectRecordArrayField(evasiveBody, "data", "evasive SQL injection filter");
    expect(evasiveRows.length, "parameterized filter must not return injected rows").toBe(0);

    // Persisted state is unchanged: the control row still exists.
    const afterRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?refresh=true`,
      { headers: { Cookie: adminCookie } },
    );
    const afterBody = await expectExactStatus(afterRes, 200, "post-SQLi list check");
    const afterRows = expectRecordArrayField(afterBody, "data", "post-SQLi list check");
    expect(afterRows.some((row) => row._id === controlEntryId)).toBe(true);
  });

  it("blocks stored XSS payloads on collection create with 403 and persists no row", async () => {
    // Positive control: safe rich-text content creates 201 and persists unchanged,
    // proving the collection endpoint exists before the negative assertion runs.
    const safeRes = await safeFetch(`${BASE_URL}/api/collections/${POSTS_COLLECTION}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
        "X-Test-Security": "true",
      },
      body: JSON.stringify({
        title: SAFE_TITLE,
        content: SAFE_RICH_CONTENT,
        status: "draft",
      }),
    });
    const safeBody = await expectExactStatus(safeRes, 201, "safe rich-text create");
    expect(safeBody.success).toBe(true);
    const safeId = entryIdFromCreate(safeBody, "safe rich-text create");
    createdEntryIds.push(safeId);
    const safePersisted = await fetchEntry(safeId, "safe rich-text persisted entry");
    expect(expectStringField(safePersisted, "title", "safe rich-text persisted entry")).toBe(
      SAFE_TITLE,
    );
    expect(expectStringField(safePersisted, "content", "safe rich-text persisted entry")).toBe(
      SAFE_RICH_CONTENT,
    );

    // Snapshot rows before the blocked mutation so persistence is proven unchanged.
    const beforeRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?refresh=true`,
      { headers: { Cookie: adminCookie } },
    );
    const beforeBody = await expectExactStatus(beforeRes, 200, "pre-XSS list");
    const beforeRows = expectRecordArrayField(beforeBody, "data", "pre-XSS list");
    expect(beforeRows.some((row) => row._id === controlEntryId)).toBe(true);
    expect(beforeRows.some((row) => row._id === safeId)).toBe(true);

    const xssRes = await safeFetch(`${BASE_URL}/api/collections/${POSTS_COLLECTION}`, {
      method: "POST",
      // X-Test-Security forces the security layer in TEST_MODE (loopback requests
      // otherwise take the harness bypass); the warm lane must still scan the body.
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
        "X-Test-Security": "true",
      },
      body: JSON.stringify({
        title: XSS_TITLE_PAYLOAD,
        content: XSS_CONTENT_PAYLOAD,
        status: "draft",
      }),
    });
    await expectErrorEnvelope(xssRes, XSS_BLOCK, "XSS payload create");

    // No row was persisted for the blocked payload.
    const afterRes = await safeFetch(
      `${BASE_URL}/api/collections/${POSTS_COLLECTION}?refresh=true`,
      { headers: { Cookie: adminCookie } },
    );
    const afterBody = await expectExactStatus(afterRes, 200, "post-XSS list");
    const afterRows = expectRecordArrayField(afterBody, "data", "post-XSS list");
    expect(afterRows.length, "blocked XSS mutation must not persist a row").toBe(beforeRows.length);
    const serializedRows = JSON.stringify(afterRows);
    expect(serializedRows).not.toContain(XSS_TITLE_MARKER);
    expect(serializedRows).not.toContain(XSS_CONTENT_MARKER);
    expect(serializedRows.toLowerCase()).not.toContain("<script");

    // Clean up the safe control entry through the API.
    const deleteRes = await safeFetch(`${BASE_URL}/api/collections/${POSTS_COLLECTION}/${safeId}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    });
    const deleteBody = await expectExactStatus(deleteRes, 200, "safe rich-text entry cleanup");
    expect(deleteBody.success).toBe(true);
    const trackedIndex = createdEntryIds.indexOf(safeId);
    if (trackedIndex >= 0) createdEntryIds.splice(trackedIndex, 1);
  });

  /**
   * Config/admin namespaces must never be anonymously readable or writable.
   * Each row proves the path exists with an admin 200 before asserting the
   * unauthenticated 401 contract.
   */
  describe("config namespaces unauth deny matrix", () => {
    for (const endpoint of PROTECTED_ENDPOINTS) {
      it(`GET ${endpoint.path}: admin 200 (path exists), unauth 401 UNAUTHORIZED`, async () => {
        const adminRes = await safeFetch(`${BASE_URL}${endpoint.path}`, {
          headers: { Cookie: adminCookie },
        });
        const adminBody = await expectExactStatus(adminRes, 200, `admin GET ${endpoint.path}`);
        endpoint.assertAdminBody(adminBody, `admin GET ${endpoint.path}`);

        const unauthRes = await safeFetch(`${BASE_URL}${endpoint.path}`, {
          skipTestSecret: true,
          headers: { "X-Test-Security": "true" },
        });
        await expectErrorEnvelope(unauthRes, AUTH_REQUIRED, `unauth GET ${endpoint.path}`);
      });
    }

    it("POST /api/webhooks: admin create works (201), unauth is 401 UNAUTHORIZED", async () => {
      const createRes = await safeFetch(`${BASE_URL}/api/webhooks`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({
          name: "security-negative-control-hook",
          url: "https://example.com/security-negative-control-hook",
          events: ["entry:create"],
          active: true,
        }),
      });
      const createBody = await expectExactStatus(createRes, 201, "admin POST /api/webhooks");
      expect(createBody.success).toBe(true);
      expect(isJsonRecord(createBody.data), "admin POST /api/webhooks data must be an object").toBe(
        true,
      );
      const created = isJsonRecord(createBody.data) ? createBody.data : {};
      const webhookId = expectStringField(created, "id", "admin POST /api/webhooks");
      createdWebhookIds.push(webhookId);

      const deleteRes = await safeFetch(`${BASE_URL}/api/webhooks/${webhookId}`, {
        method: "DELETE",
        headers: { Cookie: adminCookie },
      });
      const deleteBody = await expectExactStatus(
        deleteRes,
        200,
        "admin DELETE /api/webhooks (cleanup)",
      );
      expect(deleteBody.success).toBe(true);
      const trackedIndex = createdWebhookIds.indexOf(webhookId);
      if (trackedIndex >= 0) createdWebhookIds.splice(trackedIndex, 1);

      const unauthRes = await safeFetch(`${BASE_URL}/api/webhooks`, {
        method: "POST",
        skipTestSecret: true,
        headers: { "Content-Type": "application/json", "X-Test-Security": "true" },
        body: JSON.stringify({
          name: "x",
          url: "https://example.com/x",
          events: ["entry:create"],
          active: true,
        }),
      });
      await expectErrorEnvelope(unauthRes, AUTH_REQUIRED, "unauth POST /api/webhooks");
    });
  });
});
