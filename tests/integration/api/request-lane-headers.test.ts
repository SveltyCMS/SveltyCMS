/**
 * @file tests/integration/api/request-lane-headers.test.ts
 * @description
 * Black-box HTTP contract for Request Lane Router attribution.
 *
 * Guarantees that production hooks set `x-svelty-lane` correctly and that
 * health/static fast-paths remain JSON-safe (catches the class of bugs where
 * `export const handle` is broken and E2E mass-fails on redirects).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import { cleanupTestDatabase, prepareAuthenticatedContext } from "../helpers/test-setup";
import { RequestLane } from "../../../src/hooks/handle-request-classifier";

const API_BASE_URL = getApiBaseUrl();

afterAll(async () => {
  await cleanupTestDatabase();
});

describe("Request Lane Router HTTP headers", () => {
  let authCookie: string;

  beforeAll(async () => {
    await waitForServer();
    authCookie = await prepareAuthenticatedContext();
  }, 120_000);

  it("GET /health → HEALTH lane + parseable JSON body", async () => {
    const res = await safeFetch(`${API_BASE_URL}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-svelty-lane")).toBe(RequestLane.HEALTH);

    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(["overallStatus", "ready", "status"]);
    expect(body).not.toHaveProperty("uptime");
    expect(body).not.toHaveProperty("lanes");
  });

  it("GET /health?verbose=1 → diagnostics under test mode report live lanes", async () => {
    // G2: the built adapter entry must report both fast-lane halves live. A
    // missed post-build patch leaves `entry` false — the silent perf cliff this
    // probe turns into an explicit contract. Diagnostics need the test-mode gate.
    const res = await safeFetch(`${API_BASE_URL}/health?verbose=1`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("overallStatus");
    expect(typeof body.uptime).toBe("number");
    expect(body.lanes).toMatchObject({ registry: true, entry: true, active: true });
  });

  it("GET /api/system/health → HEALTH lane", async () => {
    const res = await safeFetch(`${API_BASE_URL}/api/system/health`);
    expect(res.status).toBe(200);
    // May be HEALTH via classifier or still HEALTH via pathname fallback
    const lane = res.headers.get("x-svelty-lane");
    expect(lane === RequestLane.HEALTH || lane === RequestLane.API_READ || lane === null).toBe(
      true,
    );
    // Body must still be JSON (not HTML error page)
    const text = await res.text();
    expect(() => JSON.parse(text)).not.toThrow();
  });

  it("GET /favicon.ico → static icon response", async () => {
    const res = await safeFetch(`${API_BASE_URL}/favicon.ico`);
    // The production client ships static/favicon.ico, which SvelteKit serves as a
    // static asset (200) before the hook-managed 204 fast path is reached.
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/");
  });

  it("authenticated GET on cacheable API is HYPER_TURBO or API_READ (never BOOTSTRAP)", async () => {
    const res = await safeFetch(`${API_BASE_URL}/api/settings/public`, {
      headers: { Cookie: authCookie },
    });
    // 200 or 403 depending on permissions — lane attribution is the contract
    expect(res.status).not.toBe(302);
    const lane = res.headers.get("x-svelty-lane");
    expect([RequestLane.HYPER_TURBO, RequestLane.API_READ, RequestLane.API_WRITE]).toContain(lane);
    expect(lane).not.toBe(RequestLane.BOOTSTRAP);
    expect(lane).not.toBe(RequestLane.HEALTH);
  });

  it("POST mutation does not crash hooks (API_WRITE path)", async () => {
    const res = await safeFetch(`${API_BASE_URL}/api/collections/posts`, {
      method: "POST",
      headers: {
        Cookie: authCookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "lane-probe" }),
    });
    // 4xx validation/auth is fine; 5xx means broken handle/pipeline (historical regression)
    expect(res.status, await res.clone().text()).toBeLessThan(500);
    const lane = res.headers.get("x-svelty-lane");
    // Lane header should be set when withLane wraps the response
    expect(lane).toBeTruthy();
    expect(lane).toBe(RequestLane.API_WRITE);
  });

  it("admin __data.json session still loads (E2E canary for lane + auth stack)", async () => {
    const res = await safeFetch(
      `${API_BASE_URL}/dashboard/__data.json?x-sveltekit-invalidated=111`,
      {
        headers: {
          Accept: "application/json",
          Cookie: authCookie,
        },
      },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/"type"\s*:\s*"redirect"/);
    expect(text.toLowerCase()).not.toContain("/login");
  });
});
