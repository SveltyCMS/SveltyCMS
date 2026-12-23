/**
 * @vitest-environment jsdom
 * @file tests/unit/stores/theme-store.test.ts
 * @description Unit tests for theme-store dark mode initialization and preference persistence.
 *
 * Features:
 * - Cookie and localStorage preference retrieval
 * - Light and dark mode resolution
 * - DOM class synchronization
 * - System preference fallback
 */

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";

vi.mock("$app/env", () => ({
  browser: true,
  dev: true,
  building: false,
  version: "1.0.0",
}));

import {
  initializeDarkMode,
  setThemePreference,
  toggleDarkMode,
  useSystemPreference,
  themeStore,
  userThemePrefs,
} from "@src/stores/theme-store.svelte";
import { installThemeMocks, type ThemeMocks } from "../../helpers/theme-mocks";

describe("Theme Store - Preference and Dark Mode Resolution", () => {
  let mocks: ThemeMocks;

  beforeEach(() => {
    mocks = installThemeMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should resolve light mode and update DOM when cookie is 'light' even if OS is dark", () => {
    // OS is dark
    mocks.prefersLight = false;
    // User set cookie to light
    mocks.cookies = "theme=light";
    // Simulate DOM starting with dark (e.g. from app.html default)
    document.documentElement.classList.add("dark");

    initializeDarkMode();

    expect(themeStore.themePreference).toBe("light");
    expect(themeStore.isDarkMode).toBe(false);
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("should fallback to localStorage if cookie is not present", () => {
    mocks.prefersLight = false;
    mocks.localStorage["theme"] = "light";
    document.documentElement.classList.add("dark");

    initializeDarkMode();

    expect(themeStore.themePreference).toBe("light");
    expect(themeStore.isDarkMode).toBe(false);
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(mocks.cookies).toContain("theme=light");
  });

  it("should resolve dark mode when cookie is 'dark' even if OS is light", () => {
    mocks.prefersLight = true; // OS prefers light
    mocks.cookies = "theme=dark";

    initializeDarkMode();

    expect(themeStore.themePreference).toBe("dark");
    expect(themeStore.isDarkMode).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("light")).toBe(false);
  });

  it("should resolve system preference when preference is 'system'", () => {
    mocks.prefersLight = false; // OS is dark
    mocks.cookies = "theme=system";

    initializeDarkMode();

    expect(themeStore.themePreference).toBe("system");
    expect(themeStore.isDarkMode).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // Switch OS to light
    mocks.prefersLight = true;
    initializeDarkMode("system");
    expect(themeStore.themePreference).toBe("system");
    expect(themeStore.isDarkMode).toBe(false);
    expect(document.documentElement.classList.contains("light")).toBe(true);
  });

  it("should update cookie, localStorage, state, and DOM on setThemePreference('light')", () => {
    mocks.prefersLight = false; // OS is dark
    setThemePreference("light");

    expect(themeStore.themePreference).toBe("light");
    expect(themeStore.isDarkMode).toBe(false);
    expect(mocks.cookies).toContain("theme=light");
    expect(mocks.localStorage["theme"]).toBe("light");
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("should correctly cycle with toggleDarkMode()", () => {
    mocks.prefersLight = false; // OS is dark
    setThemePreference("dark");
    expect(themeStore.isDarkMode).toBe(true);

    toggleDarkMode();
    expect(themeStore.themePreference).toBe("light");
    expect(themeStore.isDarkMode).toBe(false);

    toggleDarkMode();
    expect(themeStore.themePreference).toBe("dark");
    expect(themeStore.isDarkMode).toBe(true);
  });

  it("toggleDarkMode from 'system' on a dark OS resolves to explicit light", () => {
    mocks.prefersLight = false; // OS dark
    initializeDarkMode();
    expect(themeStore.themePreference).toBe("system");
    expect(themeStore.isDarkMode).toBe(true);

    toggleDarkMode();

    // Opposite of the resolved dark OS → explicit light, persisted.
    expect(themeStore.themePreference).toBe("light");
    expect(themeStore.isDarkMode).toBe(false);
    expect(mocks.cookies).toContain("theme=light");
    expect(mocks.localStorage["theme"]).toBe("light");
  });

  it("toggleDarkMode from 'system' on a light OS resolves to explicit dark", () => {
    mocks.prefersLight = true; // OS light
    initializeDarkMode();
    expect(themeStore.themePreference).toBe("system");
    expect(themeStore.isDarkMode).toBe(false);

    toggleDarkMode();

    // Opposite of the resolved light OS → explicit dark, persisted.
    expect(themeStore.themePreference).toBe("dark");
    expect(themeStore.isDarkMode).toBe(true);
    expect(mocks.cookies).toContain("theme=dark");
    expect(mocks.localStorage["theme"]).toBe("dark");
  });

  it("should reset to system preference with useSystemPreference()", () => {
    setThemePreference("light");
    expect(themeStore.themePreference).toBe("light");

    useSystemPreference();
    expect(themeStore.themePreference).toBe("system");
    expect(mocks.cookies).toContain("theme=system");
    expect(mocks.localStorage["theme"]).toBe("system");
  });
});

describe("userThemePrefs optimistic overlay", () => {
  afterEach(() => {
    userThemePrefs.release();
  });

  it("merges partial layoutState updates across apply calls and over serverPrefs", () => {
    userThemePrefs.apply({ layoutState: { leftSidebar: "hidden" } });
    userThemePrefs.apply({ layoutState: { rightSidebar: "full" } });

    expect(
      userThemePrefs.getEffective({
        density: "cozy",
        layoutState: { header: "hidden", leftSidebar: "full" },
      }),
    ).toEqual({
      density: "cozy",
      layoutState: {
        header: "hidden",
        leftSidebar: "hidden",
        rightSidebar: "full",
      },
    });
  });

  it("treats explicit {} layoutState as a clear that overrides serverPrefs.layoutState", () => {
    userThemePrefs.apply({ layoutState: { leftSidebar: "hidden" } });
    userThemePrefs.apply({ layoutState: {} });

    expect(
      userThemePrefs.getEffective({
        density: "compact",
        layoutState: { leftSidebar: "full", rightSidebar: "full" },
      }),
    ).toEqual({
      density: "compact",
      layoutState: {},
    });
  });

  it("release() clears optimistic overrides so serverPrefs become authoritative", () => {
    const serverPrefs = {
      density: "spacious" as const,
      layoutState: { leftSidebar: "full" as const },
    };
    userThemePrefs.apply({ density: "compact", layoutState: {} });
    expect(userThemePrefs.getEffective(serverPrefs)?.density).toBe("compact");
    expect(userThemePrefs.getEffective(serverPrefs)?.layoutState).toEqual({});

    userThemePrefs.release();

    expect(userThemePrefs.getEffective(serverPrefs)).toEqual(serverPrefs);
    expect(userThemePrefs.getEffective(null)).toBeUndefined();
  });
});
