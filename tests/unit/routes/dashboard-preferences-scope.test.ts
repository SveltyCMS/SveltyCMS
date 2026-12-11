/**
 * @file tests/unit/routes/dashboard-preferences-scope.test.ts
 * @description The dashboard layout is a USER preference. The namespace gate
 * must let editors/reviewers read and write their own layout, while
 * `scope=system` stays admin-only.
 */

import { describe, expect, it, vi } from "vitest";
import { handlePreferenceRoutes } from "@src/routes/api/[...path]/handlers/system/system-telemetry";
import { checkEndpointPermission } from "@src/databases/auth/endpoint-authorization";
import type { LocalCMS } from "@src/services/sdk";
import { createMockRequestEvent } from "../utils/mock-event";

const TENANT = "t1";
const EDITOR = { _id: "ed1", email: "editor@test.dev", role: "editor", isAdmin: false };
const ADMIN = { _id: "admin1", email: "admin@test.dev", role: "admin", isAdmin: true };
const EDITOR_ROLES = [
  { _id: "editor", name: "Editor", isAdmin: false, permissions: ["system:dashboard"] },
];

function cmsWithPreferences() {
  const preferences = {
    get: vi.fn().mockResolvedValue({ success: true, data: { preferences: [] } }),
    set: vi.fn().mockResolvedValue({ success: true }),
    delete: vi.fn().mockResolvedValue({ success: true }),
  };
  return { cms: { db: { system: { preferences } } } as unknown as LocalCMS, preferences };
}

describe("system-preferences namespace gate", () => {
  it("lets a seeded editor through with the dashboard capability", () => {
    expect(
      checkEndpointPermission(EDITOR, EDITOR_ROLES, "GET", "system-preferences", [
        "system-preferences",
      ]),
    ).toBe(true);
    expect(
      checkEndpointPermission(EDITOR, EDITOR_ROLES, "POST", "system-preferences", [
        "system-preferences",
      ]),
    ).toBe(true);
  });
});

describe("user-scope preferences", () => {
  it("reads the caller's own dashboard layout", async () => {
    const { cms, preferences } = cmsWithPreferences();
    const event = createMockRequestEvent({
      method: "GET",
      url: "/api/system-preferences?key=dashboard.layout.default",
      user: EDITOR,
      locals: { isAdmin: false },
    });

    const response = await handlePreferenceRoutes(event, cms, TENANT as never, [
      "system-preferences",
    ]);

    expect(response.status).toBe(200);
    expect(preferences.get).toHaveBeenCalledWith(
      "dashboard.layout.default",
      expect.objectContaining({ scope: "user", userId: "ed1" }),
    );
  });

  it("writes only the caller's own user-scoped key", async () => {
    const { cms, preferences } = cmsWithPreferences();
    const event = createMockRequestEvent({
      method: "POST",
      path: "system-preferences",
      body: { key: "dashboard.layout.default", value: { preferences: [] } },
      user: EDITOR,
      locals: { isAdmin: false },
    });

    const response = await handlePreferenceRoutes(event, cms, TENANT as never, [
      "system-preferences",
    ]);

    expect(response.status).toBe(200);
    expect(preferences.set).toHaveBeenCalledWith(
      "dashboard.layout.default",
      expect.anything(),
      expect.objectContaining({ scope: "user", userId: "ed1" }),
    );
  });

  it("denies system scope to an editor", async () => {
    const { cms } = cmsWithPreferences();
    const event = createMockRequestEvent({
      method: "GET",
      url: "/api/system-preferences?key=site.name&scope=system",
      user: EDITOR,
      locals: { isAdmin: false },
    });

    await expect(
      handlePreferenceRoutes(event, cms, TENANT as never, ["system-preferences"]),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("lets an admin read system scope", async () => {
    const { cms, preferences } = cmsWithPreferences();
    const event = createMockRequestEvent({
      method: "GET",
      url: "/api/system-preferences?key=site.name&scope=system",
      user: ADMIN,
      locals: { isAdmin: true },
    });

    const response = await handlePreferenceRoutes(event, cms, TENANT as never, [
      "system-preferences",
    ]);

    expect(response.status).toBe(200);
    expect(preferences.get).toHaveBeenCalledWith(
      "site.name",
      expect.objectContaining({ scope: "system", userId: undefined }),
    );
  });
});
