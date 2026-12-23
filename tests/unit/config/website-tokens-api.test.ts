/**
 * @file tests/unit/config/website-tokens-api.test.ts
 * @description Unit tests for website-tokens browser API client.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  createWebsiteToken,
  deleteWebsiteTokenById,
  listUsersForTokens,
  listWebsiteTokens,
  unwrapWebsiteTokensList,
  bulkDeleteWebsiteTokens,
} from "../../../src/routes/(app)/config/access-management/website-tokens-api";
import {
  installFetchApiMock,
  restoreFetchApiMock,
  jsonResponse,
  expectMutationWithCsrf,
  expectGetWithoutCsrf,
  type MockedFetch,
} from "../helpers/fetch-api-mock";

describe("website-tokens-api", () => {
  let fetchMock: MockedFetch;

  beforeEach(() => {
    fetchMock = installFetchApiMock({ cookie: "csrf_token=token-csrf" });
  });

  afterEach(() => {
    restoreFetchApiMock();
  });

  it("unwrapWebsiteTokensList handles success/failure", () => {
    expect(unwrapWebsiteTokensList({ success: false })).toEqual({
      items: [],
      totalItems: 0,
    });
    expect(
      unwrapWebsiteTokensList({
        success: true,
        data: [{ _id: "1" }],
        pagination: { totalItems: 5 },
      }),
    ).toEqual({ items: [{ _id: "1" }], totalItems: 5 });
  });

  it("listWebsiteTokens is GET without CSRF", async () => {
    await listWebsiteTokens(new URLSearchParams({ page: "1" }));
    expectGetWithoutCsrf(fetchMock, "/api/website-tokens?page=1");
  });

  it("createWebsiteToken posts with CSRF", async () => {
    await createWebsiteToken({ name: "ci", permissions: [], expiresAt: null });
    expectMutationWithCsrf(fetchMock, "/api/website-tokens", "POST", "token-csrf");
  });

  it("deleteWebsiteTokenById is DELETE with CSRF", async () => {
    await deleteWebsiteTokenById("tok-1");
    expectMutationWithCsrf(fetchMock, "/api/website-tokens/tok-1", "DELETE", "token-csrf");
  });

  it("listUsersForTokens keeps only id/email/username", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: [
          {
            _id: "u1",
            email: "a@b.co",
            username: "ada",
            password: "hash",
            totpSecret: "secret",
          },
        ],
      }),
    );
    const users = await listUsersForTokens();
    expect(users).toEqual([{ _id: "u1", email: "a@b.co", username: "ada" }]);
    expect(users[0]).not.toHaveProperty("password");
    expect(users[0]).not.toHaveProperty("totpSecret");
  });

  it("listUsersForTokens rejects on a null user entry", async () => {
    // The client maps `user._id` directly, so a null row throws (documented contract).
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: [null] }));
    await expect(listUsersForTokens()).rejects.toThrow();
  });

  it("listUsersForTokens tolerates non-object entries without throwing", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: ["not-a-user"] }));
    const users = await listUsersForTokens();
    expect(users).toEqual([{ _id: undefined, email: undefined, username: undefined }]);
  });

  it("bulkDeleteWebsiteTokens deletes each id", async () => {
    const { successCount } = await bulkDeleteWebsiteTokens(["a", "b"]);
    expect(successCount).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("bulkDeleteWebsiteTokens counts only successful deletes", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: false }, { ok: false, status: 500 }));
    const { successCount } = await bulkDeleteWebsiteTokens(["a", "b"]);
    expect(successCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
