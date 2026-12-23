/**
 * @file tests/unit/config/automations-api.test.ts
 * @description Unit tests for automations browser API (CSRF via fetchApi).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  listAutomations,
  createAutomation,
  updateAutomation,
  deleteAutomation,
  testAutomation,
  testUnsavedAutomation,
  saveAutomation,
} from "../../../src/routes/(app)/config/automations/automations-api";
import {
  installFetchApiMock,
  restoreFetchApiMock,
  jsonResponse,
  expectMutationWithCsrf,
  expectGetWithoutCsrf,
  type MockedFetch,
} from "../helpers/fetch-api-mock";

type MutationCase = [name: string, method: string, invoke: () => Promise<unknown>, url: string];

const mutations: MutationCase[] = [
  ["createAutomation", "POST", () => createAutomation({ name: "X" }), "/api/automations"],
  ["updateAutomation", "PATCH", () => updateAutomation("a1", { name: "Y" }), "/api/automations/a1"],
  ["deleteAutomation", "DELETE", () => deleteAutomation("a1"), "/api/automations/a1"],
  ["testAutomation", "POST", () => testAutomation("a1"), "/api/automations/a1/test"],
  [
    "testUnsavedAutomation",
    "POST",
    () => testUnsavedAutomation({ name: "Draft", operations: [] }, { title: "Sample" }),
    "/api/automations/test",
  ],
];

describe("automations-api mutations attach CSRF", () => {
  let fetchMock: MockedFetch;

  beforeEach(() => {
    fetchMock = installFetchApiMock({ cookie: "csrf_token=auto-csrf" });
  });

  afterEach(() => {
    restoreFetchApiMock();
  });

  it("list is GET without CSRF requirement", async () => {
    await listAutomations();
    expectGetWithoutCsrf(fetchMock, "/api/automations");
  });

  it.each(mutations)("%s is %s with CSRF", async (_name, method, invoke, url) => {
    await invoke();
    expectMutationWithCsrf(fetchMock, url, method, "auto-csrf");
  });

  it("testUnsavedAutomation posts the full flow to /api/automations/test", async () => {
    await testUnsavedAutomation({ name: "Draft", operations: [] }, { title: "Sample" });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/automations/test");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toEqual({
      flow: { name: "Draft", operations: [] },
      payload: { title: "Sample" },
    });
  });

  it("saveAutomation chooses POST vs PATCH", async () => {
    await saveAutomation({ name: "new" }, true);
    expect(fetchMock.mock.calls[0][1].method).toBe("POST");
    await saveAutomation({ id: "z", name: "edit" }, false);
    expect(fetchMock.mock.calls[1][0]).toBe("/api/automations/z");
    expect(fetchMock.mock.calls[1][1].method).toBe("PATCH");
  });

  it("createAutomation surfaces a non-OK response as failure", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: false, message: "nope" }, { ok: false, status: 500 }),
    );
    const result = await createAutomation({ name: "X" });
    expect(result.success).toBe(false);
  });
});
