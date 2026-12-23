/**
 * @file tests/unit/config/plugins-api.test.ts
 * @description Unit tests for extensions plugin toggle API client.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { togglePlugin } from "../../../src/routes/(app)/config/extensions/plugins-api";
import {
  installFetchApiMock,
  restoreFetchApiMock,
  jsonResponse,
  expectMutationWithCsrf,
  type MockedFetch,
} from "../helpers/fetch-api-mock";

describe("plugins-api", () => {
  let fetchMock: MockedFetch;

  beforeEach(() => {
    fetchMock = installFetchApiMock({ cookie: "csrf_token=plugin-csrf" });
  });

  afterEach(() => {
    restoreFetchApiMock();
  });

  it("POSTs toggle with CSRF and body", async () => {
    await togglePlugin("demo", true);
    expectMutationWithCsrf(fetchMock, "/api/plugins/toggle", "POST", "plugin-csrf");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      pluginId: "demo",
      enabled: true,
    });
  });

  it("toggle disables a plugin", async () => {
    await togglePlugin("my-plugin", false);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      pluginId: "my-plugin",
      enabled: false,
    });
  });

  it("handles API error response gracefully", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: false, message: "Server error" }, { ok: false, status: 500 }),
    );
    const result = await togglePlugin("demo", true);
    expect(result.success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces a thrown network error as failure", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    const result = await togglePlugin("demo", true);
    expect(result.success).toBe(false);
  });

  it("includes CSRF token from cookie", async () => {
    fetchMock = installFetchApiMock({ cookie: "csrf_token=custom-value; other=stuff" });
    await togglePlugin("test", true);
    expectMutationWithCsrf(fetchMock, "/api/plugins/toggle", "POST", "custom-value");
  });

  it("prefers __Host-csrf_token over the plain cookie", async () => {
    fetchMock = installFetchApiMock({
      cookie: "__Host-csrf_token=host-token; csrf_token=plain-token",
    });
    await togglePlugin("test", true);
    expectMutationWithCsrf(fetchMock, "/api/plugins/toggle", "POST", "host-token");
  });
});
