/**
 * @file tests/unit/helpers/fetch-api-mock.ts
 * @description Shared scaffold for browser API-client unit tests.
 *
 * Installs a mocked `globalThis.fetch` plus a stubbed `document.cookie`, so the
 * shared `fetchApi` transport (and raw `fetch` list clients) can be exercised
 * with a single, leak-free lifecycle. Reuses `stub-global.ts` for global
 * restoration — `fetch` is registered via `stubGlobal` (not a bare assignment)
 * so `unstubAllGlobals` restores the native function instead of leaking the mock
 * into the next test file.
 *
 * ### Features:
 * - `installFetchApiMock` / `restoreFetchApiMock` — beforeEach/afterEach pair
 * - `jsonResponse` — minimal fetch Response stand-in (ok/status/json)
 * - `expectMutationWithCsrf` / `expectGetWithoutCsrf` — URL/method/CSRF assertions
 */

import { vi, expect } from "vitest";
import { stubDocumentCookie, stubGlobal, unstubAllGlobals } from "./stub-global";

/** A `vi.fn` stand-in for `globalThis.fetch` (same type the config tests use). */
export type MockedFetch = ReturnType<typeof vi.fn>;

/** The shape `fetchApi` reads off the resolved fetch result. */
export interface MockResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

/** Build a fetch Response stand-in with a JSON body. */
export function jsonResponse(
  body: unknown,
  init: { ok?: boolean; status?: number } = {},
): MockResponse {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  };
}

export interface InstallFetchApiMockOptions {
  /** Raw `document.cookie` value to expose (defaults to `csrf_token=unit-csrf`). */
  cookie?: string;
  /** Default JSON body for every fetch (override per test with `mockResolvedValueOnce`). */
  defaultJson?: unknown;
}

/**
 * Install the shared fetch/cookie scaffold. Returns the mock so individual tests
 * can queue per-call responses.
 */
export function installFetchApiMock(options: InstallFetchApiMockOptions = {}): MockedFetch {
  const fetchMock = vi
    .fn()
    .mockResolvedValue(jsonResponse(options.defaultJson ?? { success: true, data: {} }));
  stubGlobal("fetch", fetchMock);
  stubDocumentCookie(() => options.cookie ?? "csrf_token=unit-csrf");
  return fetchMock;
}

/** Restore `fetch`/`document` and clear mock call history (afterEach). */
export function restoreFetchApiMock(): void {
  unstubAllGlobals();
  vi.clearAllMocks();
}

function firstCallFor(fetchMock: MockedFetch, url: string): unknown[] | undefined {
  return fetchMock.mock.calls.find((call) => call[0] === url);
}

/**
 * Assert a mutation was issued to `url` with `method` and the CSRF header from
 * the cookie. `token` defaults to the scaffold's `unit-csrf` value.
 */
export function expectMutationWithCsrf(
  fetchMock: MockedFetch,
  url: string,
  method: string,
  token = "unit-csrf",
): void {
  const call = firstCallFor(fetchMock, url);
  expect(call, `expected a fetch call to ${url}`).toBeDefined();
  const init = call?.[1] as { method?: string; headers?: Record<string, string> } | undefined;
  expect(init?.method).toBe(method);
  expect(init?.headers?.["X-CSRF-Token"]).toBe(token);
}

/** Assert a GET was issued to `url` without a CSRF header. */
export function expectGetWithoutCsrf(fetchMock: MockedFetch, url: string): void {
  const call = firstCallFor(fetchMock, url);
  expect(call, `expected a fetch call to ${url}`).toBeDefined();
  const init = call?.[1] as { method?: string; headers?: Record<string, string> } | undefined;
  expect(init?.method ?? "GET").toBe("GET");
  expect(init?.headers?.["X-CSRF-Token"]).toBeUndefined();
}
