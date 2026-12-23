/**
 * @file tests/unit/config/trash-api.test.ts
 * @description Unit tests for trash browser API client.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  unwrapTrashList,
  listTrash,
  restoreTrashItem,
} from "../../../src/routes/(app)/config/trash/trash-api";
import {
  installFetchApiMock,
  restoreFetchApiMock,
  jsonResponse,
  expectMutationWithCsrf,
  expectGetWithoutCsrf,
  type MockedFetch,
} from "../helpers/fetch-api-mock";

describe("trash-api", () => {
  let fetchMock: MockedFetch;

  beforeEach(() => {
    fetchMock = installFetchApiMock({ cookie: "csrf_token=trash-csrf" });
  });

  afterEach(() => {
    restoreFetchApiMock();
  });

  it("unwrapTrashList handles success/failure", () => {
    expect(unwrapTrashList({ success: false })).toEqual([]);
    expect(unwrapTrashList({ success: true, data: [{ _id: "1" }] })).toHaveLength(1);
  });

  it("restore posts with CSRF", async () => {
    await restoreTrashItem("posts", "e1");
    expectMutationWithCsrf(fetchMock, "/api/trash/restore", "POST", "trash-csrf");
  });

  it("listTrash is GET without CSRF", async () => {
    await listTrash();
    expectGetWithoutCsrf(fetchMock, "/api/trash");
  });

  it("restoreTrashItem surfaces a non-OK response as failure", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: false }, { ok: false, status: 403 }));
    const result = await restoreTrashItem("posts", "e1");
    expect(result.success).toBe(false);
  });
});
