/**
 * @file tests/integration/routes/sidebar-ssr.test.ts
 * @description Server-render contract for the collections sidebar on collection routes.
 *
 * The sidebar tree used to be populated only by a client-only `$effect` in
 * `(app)/+layout.svelte`, so the SSR HTML (and the hydration frame) rendered
 * "No collections found." before the effect filled the store — a visible
 * empty -> filled flash on every reload of `/en/collection/<id>`.
 *
 * Features:
 * - Provisions an isolated collection fixture via `/api/testing` and recompiles content structure
 * - Fetches `/en/collection/<id>` over HTTP with an authenticated session cookie (no test secret)
 * - Asserts the collection link is present in the SSR HTML and the empty state is absent
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanupTestDatabase,
  getApiBaseUrl,
  prepareAuthenticatedContext,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";

const API = getApiBaseUrl();
const LANGUAGE = "en";
const COLLECTION_ID = `sidebarssr${Date.now().toString(36)}`;
const COLLECTION_PATH = `/${LANGUAGE}/collection/${COLLECTION_ID}`;

const COLLECTION_SCHEMA = {
  _id: COLLECTION_ID,
  name: "Sidebar SSR Contract",
  path: `/collection/${COLLECTION_ID}`,
  fields: [{ db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" }],
};

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("Collections sidebar — SSR", () => {
  let adminCookie = "";

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    expect(adminCookie.length, "admin session cookie must be non-empty").toBeGreaterThan(0);

    const provisioned: unknown = await testingAction("create-collection", {
      schema: COLLECTION_SCHEMA,
    });
    expect(
      isJsonRecord(provisioned) && provisioned.success === true,
      `create-collection fixture failed: ${JSON.stringify(provisioned)}`,
    ).toBe(true);

    const recompileRes = await safeFetch(`${API}/api/content-structure`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
        Origin: API,
      },
      skipTestSecret: true,
      body: JSON.stringify({ action: "recompile" }),
    });
    expect(recompileRes.status, "POST /api/content-structure recompile status").toBe(200);
    const recompileBody: unknown = await recompileRes.json();
    expect(
      isJsonRecord(recompileBody) && recompileBody.success === true,
      `content-structure recompile failed: ${JSON.stringify(recompileBody)}`,
    ).toBe(true);
  }, 120_000);

  afterAll(async () => {
    await cleanupTestDatabase();
  });

  it("is server-rendered, so a reload never flashes the empty state", async () => {
    const response = await safeFetch(`${API}${COLLECTION_PATH}`, {
      headers: {
        Cookie: adminCookie,
        Accept: "text/html",
      },
      skipTestSecret: true,
    });
    expect(response.status, `GET ${COLLECTION_PATH}`).toBe(200);
    const html = await response.text();

    // The collection row is part of the first response (preload-ready <a href>).
    expect(html).toContain(`href="${COLLECTION_PATH}"`);
    // ...and the empty state never shipped in the same response.
    expect(html).not.toContain("No collections found.");
  });
});
