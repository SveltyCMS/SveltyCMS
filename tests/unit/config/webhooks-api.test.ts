/**
 * @file tests/unit/config/webhooks-api.test.ts
 * @description Unit tests for webhooks browser API client (reference Testing 2026).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  listWebhooks,
  createWebhook,
  deleteWebhook,
  testWebhookDelivery,
  saveWebhook,
} from "../../../src/routes/(app)/config/webhooks/webhooks-api";
import {
  installFetchApiMock,
  restoreFetchApiMock,
  jsonResponse,
  expectMutationWithCsrf,
  expectGetWithoutCsrf,
  type MockedFetch,
} from "../helpers/fetch-api-mock";

describe("webhooks-api + fetchApi CSRF", () => {
  let fetchMock: MockedFetch;

  beforeEach(() => {
    fetchMock = installFetchApiMock({ cookie: "csrf_token=unit-csrf-token" });
  });

  afterEach(() => {
    restoreFetchApiMock();
  });

  it("listWebhooks uses GET without requiring CSRF", async () => {
    await listWebhooks();
    expectGetWithoutCsrf(fetchMock, "/api/webhooks");
  });

  it("createWebhook POSTs with CSRF and JSON body", async () => {
    await createWebhook({ name: "N", url: "https://ex.com", events: ["entry:publish"] });
    expectMutationWithCsrf(fetchMock, "/api/webhooks", "POST", "unit-csrf-token");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toEqual({ name: "N", url: "https://ex.com", events: ["entry:publish"] });
  });

  it("deleteWebhook and testWebhookDelivery attach CSRF", async () => {
    await deleteWebhook("w1");
    await testWebhookDelivery("w1");
    expectMutationWithCsrf(fetchMock, "/api/webhooks/w1", "DELETE", "unit-csrf-token");
    expectMutationWithCsrf(fetchMock, "/api/webhooks/w1/test", "POST", "unit-csrf-token");
  });

  it("saveWebhook routes to create vs update", async () => {
    await saveWebhook({ name: "A", url: "https://a.com", events: [] });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/webhooks");
    expect(fetchMock.mock.calls[0][1].method).toBe("POST");

    await saveWebhook({ id: "x", name: "B", url: "https://b.com", events: [] });
    expect(fetchMock.mock.calls[1][0]).toBe("/api/webhooks/x");
    expect(fetchMock.mock.calls[1][1].method).toBe("PATCH");
  });

  it("createWebhook surfaces a non-OK response as failure", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: false, message: "bad" }, { ok: false, status: 400 }),
    );
    const result = await createWebhook({ name: "N", url: "https://ex.com", events: [] });
    expect(result.success).toBe(false);
  });
});
