/**
 * @file tests/unit/config/widgets-api.test.ts
 * @description Unit tests for extensions widgets browser API client.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  listWidgets,
  setWidgetStatus,
  uninstallWidget,
  unwrapWidgetList,
} from "../../../src/routes/(app)/config/extensions/widgets-api";
import {
  installFetchApiMock,
  restoreFetchApiMock,
  jsonResponse,
  expectMutationWithCsrf,
  expectGetWithoutCsrf,
  type MockedFetch,
} from "../helpers/fetch-api-mock";

describe("widgets-api", () => {
  let fetchMock: MockedFetch;

  beforeEach(() => {
    fetchMock = installFetchApiMock({ cookie: "csrf_token=widget-csrf" });
  });

  afterEach(() => {
    restoreFetchApiMock();
  });

  it("unwrapWidgetList handles envelopes", () => {
    expect(unwrapWidgetList({ success: false })).toEqual([]);
    expect(
      unwrapWidgetList({
        success: true,
        data: { widgets: [{ name: "a", isActive: true }] },
      }),
    ).toHaveLength(1);
  });

  it("listWidgets is GET without CSRF", async () => {
    await listWidgets();
    expectGetWithoutCsrf(fetchMock, "/api/widgets/list");
  });

  it("setWidgetStatus posts with CSRF and tenant header", async () => {
    await setWidgetStatus("input", false, "tenant-1");
    expectMutationWithCsrf(fetchMock, "/api/widgets/status", "POST", "widget-csrf");
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers["X-Tenant-ID"]).toBe("tenant-1");
  });

  it("uninstallWidget posts with CSRF", async () => {
    await uninstallWidget("custom-widget");
    expectMutationWithCsrf(fetchMock, "/api/widgets/uninstall", "POST", "widget-csrf");
  });

  it("setWidgetStatus surfaces a non-OK response as failure", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: false }, { ok: false, status: 500 }));
    const result = await setWidgetStatus("input", false);
    expect(result.success).toBe(false);
  });
});
