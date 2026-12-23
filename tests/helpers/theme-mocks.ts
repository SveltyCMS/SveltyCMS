/**
 * @file tests/helpers/theme-mocks.ts
 * @description jsdom mocks for the theme store's browser APIs (cookie, localStorage, matchMedia).
 *
 * Features:
 * - Installs a `document.cookie` getter/setter backed by a mutable string
 * - Installs a `localStorage` shim backed by a mutable record
 * - Installs `window.matchMedia` driven by a mutable `prefersLight` flag
 * - Returns the mutable state so a test can steer each scenario before asserting
 */
import { vi } from "vitest";

export interface ThemeMocks {
  /** Raw cookie string (the theme store reads/writes `theme=…` through this). */
  cookies: string;
  /** Mutable localStorage backing store. */
  localStorage: Record<string, string>;
  /** Whether the OS prefers a light color scheme. */
  prefersLight: boolean;
}

/**
 * Install the theme store's browser API mocks and return the mutable state.
 *
 * `prefersLight === false` models a dark OS (the default in the original suite),
 * matching `resolveDarkMode`'s "priority System: if light is preferred use it,
 * otherwise dark".
 */
export function installThemeMocks(initial: Partial<ThemeMocks> = {}): ThemeMocks {
  const state: ThemeMocks = {
    cookies: initial.cookies ?? "",
    localStorage: initial.localStorage ?? {},
    prefersLight: initial.prefersLight ?? false,
  };

  Object.defineProperty(document, "cookie", {
    get: () => state.cookies,
    set: (val: string) => {
      const [cookiePart] = val.split(";");
      const [k, v] = cookiePart.split("=");
      const existing = state.cookies
        ? state.cookies.split("; ").filter((c) => !c.startsWith(`${k}=`))
        : [];
      if (v !== undefined) existing.push(`${k}=${v}`);
      state.cookies = existing.join("; ");
    },
    configurable: true,
  });

  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: vi.fn((key: string) => state.localStorage[key] ?? null),
      setItem: vi.fn((key: string, val: string) => {
        state.localStorage[key] = val;
      }),
      removeItem: vi.fn((key: string) => {
        delete state.localStorage[key];
      }),
      clear: vi.fn(() => {
        state.localStorage = {};
      }),
    },
    configurable: true,
    writable: true,
  });

  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("light") ? state.prefersLight : !state.prefersLight,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));

  document.documentElement.className = "";

  return state;
}
