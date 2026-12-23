/**
 * @file tests/unit/services/core/admin-theme-service.test.ts
 * @description Unit tests for AdminThemeService.getThemeById — tenant-scoped theme
 * lookup with admin config extraction and default fallback.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMock = vi.hoisted(() => ({
  getDb: vi.fn(),
}));

vi.mock("@src/databases/db", () => dbMock);

vi.mock("@src/databases/theme-manager", () => ({
  ThemeManager: {
    getInstance: () => ({ getTheme: vi.fn(), refresh: vi.fn() }),
  },
  DEFAULT_THEME: {},
}));

import { AdminThemeService, sanitizeCss } from "@src/services/core/admin-theme-service";

function makeTheme(id: string, config?: unknown) {
  return {
    _id: id,
    name: `Theme ${id}`,
    isActive: false,
    isDefault: false,
    config,
  };
}

describe("AdminThemeService.getThemeById", () => {
  const service = AdminThemeService.getInstance();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null when the DB is unavailable", async () => {
    dbMock.getDb.mockReturnValue(null);

    await expect(service.getThemeById("t1")).resolves.toBeNull();
  });

  it("returns null when no theme matches the id", async () => {
    const themes = { getAllThemes: vi.fn().mockResolvedValue([makeTheme("a")]) };
    dbMock.getDb.mockReturnValue({ system: { themes } });

    await expect(service.getThemeById("missing")).resolves.toBeNull();
    expect(themes.getAllThemes).toHaveBeenCalled();
  });

  it("returns the matching theme with its stored admin config", async () => {
    const adminTheme = { id: "default", name: "Default", density: "compact" };
    const themes = {
      getAllThemes: vi.fn().mockResolvedValue([makeTheme("t1", { adminTheme }), makeTheme("t2")]),
    };
    dbMock.getDb.mockReturnValue({ system: { themes } });

    await expect(service.getThemeById("t1")).resolves.toEqual({
      id: "t1",
      name: "Theme t1",
      adminTheme,
    });
  });

  it("builds defaults when the matching theme has no admin config", async () => {
    const themes = { getAllThemes: vi.fn().mockResolvedValue([makeTheme("t1")]) };
    dbMock.getDb.mockReturnValue({ system: { themes } });

    const result = await service.getThemeById("t1");

    expect(result).not.toBeNull();
    expect(result?.adminTheme.density).toBe("cozy");
    expect(result?.adminTheme.name).toBe("Theme t1");
  });
});

describe("sanitizeCss", () => {
  it("strips script blocks and their contents", () => {
    const result = sanitizeCss("<script>alert(1)</script>body{color:red}");

    expect(result).not.toContain("alert(1)");
    expect(result).not.toContain("<script");
    expect(result).toContain("body");
  });

  it("blocks vbscript and data URI injections", () => {
    const result = sanitizeCss("a{vbscript:msgbox(1); b:data:image/svg+xml;base64,PHN2Zz4=}");

    expect(result).not.toContain("vbscript");
    expect(result).not.toContain("data:image/svg");
    expect(result).toContain("/* blocked */");
  });

  it("blocks url, expression, javascript, behavior and @import", () => {
    const result = sanitizeCss(
      "x{background:url(http://evil); y:expression(alert(1)); z:javascript:void(0); w:behavior:url(x); @import url(x);}",
    );

    expect(result).toContain("url()");
    expect(result).not.toContain("javascript:");
    expect(result).not.toContain("@import");
  });
});
