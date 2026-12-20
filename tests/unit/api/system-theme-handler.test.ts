/**
 * @file tests/unit/api/system-theme-handler.test.ts
 * @description Unit tests for handleThemeRoutes (`/api/theme/*`).
 *
 * Features:
 * - Valibot rejection (400) for invalid density and variant on POST /api/theme/admin-theme
 * - Delegation of POST /api/theme/update-theme to adminThemeService.saveAdminTheme
 * - Handling of empty string and omitted customCss plus real CSS sanitization
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import type { LocalCMS } from "@src/services/sdk";

const { mockSaveAdminTheme, mockGetTheme } = vi.hoisted(() => ({
  mockSaveAdminTheme: vi.fn(),
  mockGetTheme: vi.fn(),
}));

vi.mock("@src/services/core/admin-theme-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/core/admin-theme-service")>();
  return {
    ...actual,
    adminThemeService: {
      ...actual.adminThemeService,
      saveAdminTheme: mockSaveAdminTheme,
    },
  };
});

vi.mock("@src/databases/theme-manager", () => ({
  ThemeManager: {
    getInstance: () => ({
      getTheme: mockGetTheme,
    }),
  },
}));

import { handleThemeRoutes } from "@src/routes/api/[...path]/handlers/system/system-theme";

function makeEvent(method: string, url: string, body?: unknown): RequestEvent {
  return {
    request: new Request(url, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    locals: { user: { _id: "admin-1" }, isAdmin: true },
  } as unknown as RequestEvent;
}

describe("handleThemeRoutes", () => {
  const cms = {} as unknown as LocalCMS;
  const tenantId = "tenant-1" as DatabaseId;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSaveAdminTheme.mockResolvedValue({ id: "theme-1", customCss: "" });
  });

  it("rejects invalid density on POST /api/theme/admin-theme with 400", async () => {
    const event = makeEvent("POST", "http://localhost/api/theme/admin-theme", {
      density: "ultra",
    });

    await expect(
      handleThemeRoutes(event, cms, tenantId, ["theme", "admin-theme"]),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_FAILED" });
    expect(mockSaveAdminTheme).not.toHaveBeenCalled();
  });

  it("rejects invalid variant on POST /api/theme/admin-theme with 400", async () => {
    const event = makeEvent("POST", "http://localhost/api/theme/admin-theme", {
      variant: "glass",
    });

    await expect(
      handleThemeRoutes(event, cms, tenantId, ["theme", "admin-theme"]),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_FAILED" });
    expect(mockSaveAdminTheme).not.toHaveBeenCalled();
  });

  it("accepts valid density and variant on POST /api/theme/admin-theme", async () => {
    const saved = { density: "compact", variant: "elevated" };
    mockSaveAdminTheme.mockResolvedValue(saved);
    const event = makeEvent("POST", "http://localhost/api/theme/admin-theme", saved);

    const res = await handleThemeRoutes(event, cms, tenantId, ["theme", "admin-theme"]);
    expect(res.status).toBe(200);
    expect(mockSaveAdminTheme).toHaveBeenCalledWith(saved, tenantId);
  });

  it("delegates POST /api/theme/update-theme with sanitized customCss to saveAdminTheme", async () => {
    const event = makeEvent("POST", "http://localhost/api/theme/update-theme", {
      themeId: "theme-42",
      customCss: "@import 'evil.css'; body { color: #111; }",
    });

    const res = await handleThemeRoutes(event, cms, tenantId, ["theme", "update-theme"]);
    expect(res.status).toBe(200);
    expect(mockSaveAdminTheme).toHaveBeenCalledTimes(1);
    const [payload, calledTenant, calledThemeId] = mockSaveAdminTheme.mock.calls[0] as [
      { customCss: string },
      string,
      string,
    ];
    expect(calledTenant).toBe(tenantId);
    expect(calledThemeId).toBe("theme-42");
    expect(payload.customCss).toContain("/* blocked */");
    expect(payload.customCss).toContain("body { color: #111; }");
  });

  it("delegates POST /api/theme/update-theme with customCss: '' without omitting it", async () => {
    const event = makeEvent("POST", "http://localhost/api/theme/update-theme", {
      themeId: "theme-42",
      customCss: "",
    });

    const res = await handleThemeRoutes(event, cms, tenantId, ["theme", "update-theme"]);
    expect(res.status).toBe(200);
    expect(mockSaveAdminTheme).toHaveBeenCalledWith({ customCss: "" }, tenantId, "theme-42");
  });

  it("defaults omitted customCss to '' on POST /api/theme/update-theme", async () => {
    const event = makeEvent("POST", "http://localhost/api/theme/update-theme", {
      themeId: "theme-42",
    });

    const res = await handleThemeRoutes(event, cms, tenantId, ["theme", "update-theme"]);
    expect(res.status).toBe(200);
    expect(mockSaveAdminTheme).toHaveBeenCalledWith({ customCss: "" }, tenantId, "theme-42");
  });
});
