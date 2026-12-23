/**
 * @file tests/unit/config/appearance-api.test.ts
 * @description Unit tests for appearance/theme browser API client.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  listThemes,
  listMarketplaceThemes,
  activateTheme,
  createTheme,
  cloneTheme,
  deleteTheme,
  saveAdminTheme,
  resetAdminTheme,
  installMarketplaceTheme,
  importThemePreset,
  updateUserThemePrefs,
} from "@utils/appearance-api";
import {
  installFetchApiMock,
  restoreFetchApiMock,
  jsonResponse,
  expectMutationWithCsrf,
  type MockedFetch,
} from "../helpers/fetch-api-mock";

type MutationCase = [name: string, method: string, invoke: () => Promise<unknown>, url: string];

const mutations: MutationCase[] = [
  ["activateTheme", "POST", () => activateTheme("theme-1"), "/api/theme/activate"],
  ["createTheme", "POST", () => createTheme({ name: "N", settings: {} }), "/api/theme/create"],
  ["cloneTheme", "POST", () => cloneTheme("src", "N"), "/api/theme/clone"],
  ["deleteTheme", "POST", () => deleteTheme("t1"), "/api/theme/delete"],
  ["saveAdminTheme", "POST", () => saveAdminTheme({ density: "cozy" }), "/api/theme/admin-theme"],
  ["resetAdminTheme", "DELETE", () => resetAdminTheme(), "/api/theme/admin-theme"],
  [
    "installMarketplaceTheme",
    "POST",
    () => installMarketplaceTheme("m1"),
    "/api/marketplace/install",
  ],
  ["importThemePreset", "POST", () => importThemePreset("{}"), "/api/theme/import-preset"],
  [
    "updateUserThemePrefs",
    "PUT",
    () => updateUserThemePrefs({ density: "compact" }),
    "/api/user/update-user-attributes",
  ],
];

describe("appearance-api", () => {
  let fetchMock: MockedFetch;

  beforeEach(() => {
    fetchMock = installFetchApiMock({ cookie: "csrf_token=theme-csrf" });
  });

  afterEach(() => {
    restoreFetchApiMock();
  });

  it("listThemes handles raw array body", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: "a", name: "A", isActive: true }]));
    const themes = await listThemes();
    expect(themes).toHaveLength(1);
    expect(themes[0].name).toBe("A");
  });

  it("listThemes returns [] on a network error", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(listThemes()).resolves.toEqual([]);
  });

  it("listMarketplaceThemes unwraps the data envelope", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ data: { items: [{ id: "m" }], source: "remote" } }),
    );
    const result = await listMarketplaceThemes();
    expect(result.source).toBe("remote");
    expect(result.items).toHaveLength(1);
  });

  it.each(mutations)("%s is %s with CSRF", async (_name, method, invoke, url) => {
    await invoke();
    expectMutationWithCsrf(fetchMock, url, method, "theme-csrf");
  });

  it("updateUserThemePrefs posts the nested user payload", async () => {
    await updateUserThemePrefs({ density: "compact" });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toEqual({
      user_id: "self",
      newUserData: { preferences: { theme: { density: "compact" } } },
    });
  });

  it("activateTheme surfaces non-OK responses as failure", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: false, message: "bad" }, { ok: false, status: 400 }),
    );
    const result = await activateTheme("theme-1");
    expect(result.success).toBe(false);
  });
});
