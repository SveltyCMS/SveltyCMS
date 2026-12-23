/**
 * @file tests/unit/hooks/setup.test.ts
 * @description Comprehensive tests for handleSetup middleware with proper redirect validation
 */

// --- SvelteKit is globally mocked in tests/unit/bun-preload.ts ---

import { handleTurboPipeline as handleSetup } from "@src/hooks/handle-turbo-pipeline.server";
import { invalidateSetupCache } from "@utils/server/setup-check";
import { setSystemState } from "@src/stores/system/state.svelte.ts";
import { createSetupStateMemo } from "@utils/server/setup-state-memo";
import { createMockEvent } from "./hooks-fixtures";

// Use global mockSetupCheck from tests/unit/bun-preload.ts
const mockSetupCheck = (globalThis as any).mockSetupCheck;

// --- Test Utilities ---

function createMockResponse(status = 200): Response {
  return new Response("test body", { status });
}

/** Helper to assert a redirect error or response */
function expectRedirect(
  resOrErr: any,
  expectedStatus: number,
  expectedLocation: string,
  label?: string,
) {
  let status, location;

  if (resOrErr instanceof Response) {
    status = resOrErr.status;
    location = resOrErr.headers.get("location");
  } else {
    status = resOrErr.status;
    location = resOrErr.location;
  }

  if (status !== expectedStatus || location !== expectedLocation) {
    console.error("Caught unexpected response/error instead of expected redirect:", resOrErr);
  }

  expect(status, label).toBe(expectedStatus);
  expect(location, label).toBe(expectedLocation);
}

describe("handleSetup Middleware", () => {
  let mockResolve: ReturnType<typeof vi.fn>;
  let mockResponse: Response;

  beforeAll(async () => {
    // handleSetup is already imported statically
  });

  beforeEach(async () => {
    mockResponse = createMockResponse();
    mockResolve = vi.fn(() => Promise.resolve(mockResponse));
    mockSetupCheck.setSetupComplete(true);
    invalidateSetupCache();
  });

  // ---------------------------------------------------------------------
  // Setup State Detection
  // ---------------------------------------------------------------------
  describe("Setup State Detection", () => {
    it("detects when config file is missing", async () => {
      mockSetupCheck.setSetupComplete(false);
      const event = createMockEvent("/dashboard");
      const response = await handleSetup({ event, resolve: mockResolve });
      expectRedirect(response, 302, "/setup?from=%2Fdashboard");
    });

    it("detects when config values are empty", async () => {
      mockSetupCheck.setSetupComplete(false);

      const event = createMockEvent("/dashboard");
      const response = await handleSetup({ event, resolve: mockResolve });
      expectRedirect(response, 302, "/setup?from=%2Fdashboard");
    });

    it("allows access when setup is complete", async () => {
      mockSetupCheck.setSetupComplete(true);

      const event = createMockEvent("/dashboard");
      const response = await handleSetup({ event, resolve: mockResolve });
      // The turbo pipeline rebuilds pass-through responses (withMutableHeaders)
      // to inject security/cache headers — assert the preserved payload, not
      // the original Response identity.
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("test body");
    });
  });

  // ---------------------------------------------------------------------
  // Allowed Routes During Setup
  // ---------------------------------------------------------------------
  describe("Allowed Routes During Setup", () => {
    const allowed = [
      "/setup",
      "/setup/database",
      "/_app/immutable/chunks/index.js",
      "/static/logo.png",
      "/files/global/abc123/original/testthumb-abc123.png",
      "/favicon.ico",
      "/health",
    ];
    const notAllowed = ["/"];
    beforeEach(() => {
      mockSetupCheck.setSetupComplete(false);
    });

    it("allows bootstrap/setup/static paths during incomplete setup", async () => {
      for (const path of allowed) {
        // Each iteration consumes the response body — use a fresh pass-through Response.
        mockResolve.mockImplementation(() => Promise.resolve(createMockResponse()));
        const event = createMockEvent(path);
        const response = await handleSetup({ event, resolve: mockResolve });

        if (path === "/health" || path === "/api/system/health") {
          // Health check bypass returns its own response, not mockResponse
          expect(response.status, `${path}: status`).toBe(200);
          const data = await response.json();
          expect(data.status, `${path}: health status`).toBeDefined();
        } else {
          // The turbo pipeline rebuilds pass-through responses (withMutableHeaders)
          // to inject security/cache headers for static assets — assert the
          // preserved payload, not the original Response identity.
          expect(response.status, `${path}: status`).toBe(200);
          expect(await response.text(), `${path}: body`).toBe("test body");
        }
      }
    });

    it("redirects non-allowed paths to /setup during incomplete setup", async () => {
      for (const path of notAllowed) {
        const event = createMockEvent(path);
        const response = await handleSetup({ event, resolve: mockResolve });
        const expected = path === "/" ? "/setup" : `/setup?from=${encodeURIComponent(path)}`;
        expectRedirect(response, 302, expected, `${path}: redirect to setup`);
      }
    });

    it("blocks /api/system/version during incomplete setup", async () => {
      const event = createMockEvent("/api/system/version");
      const response = await handleSetup({ event, resolve: mockResolve });
      expect(response.status).toBe(503);
      const data = await response.json();
      expect(data.error).toContain("Setup incomplete");
    });

    it("allows /.well-known/security.txt as a fast-bypass route", async () => {
      const event = createMockEvent("/.well-known/security.txt");
      const response = await handleSetup({ event, resolve: mockResolve });
      // Static fast-bypass: the pipeline rebuilds it with the immutable
      // long-cache contract — assert that contract + the preserved body.
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(await response.text()).toBe("test body");
    });
  });

  // ---------------------------------------------------------------------
  // Redirect to Setup
  // ---------------------------------------------------------------------
  describe("Redirect to Setup", () => {
    beforeEach(() => {
      mockSetupCheck.setSetupComplete(false);
    });

    const nonApiRoutes = ["/dashboard", "/login"];
    it("redirects non-API routes to /setup with the original path", async () => {
      for (const route of nonApiRoutes) {
        const event = createMockEvent(route);
        const response = await handleSetup({ event, resolve: mockResolve });
        expectRedirect(
          response,
          302,
          `/setup?from=${encodeURIComponent(route)}`,
          `${route}: redirect to setup`,
        );
      }
    });

    it("returns 503 for /api/collections during setup", async () => {
      const event = createMockEvent("/api/collections");
      const response = await handleSetup({ event, resolve: mockResolve });
      expect(response.status).toBe(503);
      const data = await (response.clone ? response.clone() : response).json();
      expect(data.error).toContain("Setup incomplete");
    });

    it("returns 503 with 'Admin creation required' when config exists but no admin", async () => {
      mockSetupCheck.setSetupState(mockSetupCheck.SetupState.MISSING_ADMIN);
      const event = createMockEvent("/api/collections");
      const response = await handleSetup({ event, resolve: mockResolve });
      expect(response.status).toBe(503);
      const data = await (response.clone ? response.clone() : response).json();
      expect(data.error).toContain("Setup incomplete");
    });
  });

  // ---------------------------------------------------------------------
  // Block Setup After Completion
  // ---------------------------------------------------------------------
  describe("Block Setup After Completion", () => {
    beforeEach(() => {
      mockSetupCheck.setSetupComplete(true);
    });

    it("redirects /setup to / when setup complete", async () => {
      // Set system state to READY so the redirect logic triggers
      setSystemState("READY");

      // Disable TEST_MODE so the redirect logic actually runs (CI sets TEST_MODE=true globally)
      const originalTestMode = process.env.TEST_MODE;
      process.env.TEST_MODE = undefined;
      try {
        const event = createMockEvent("/setup");
        event.locals.__setupConfigExists = true;
        const response = await handleSetup({ event, resolve: mockResolve });
        expectRedirect(response, 302, "/");
      } finally {
        // Restore TEST_MODE
        if (originalTestMode !== undefined) {
          process.env.TEST_MODE = originalTestMode;
        }
      }
    });
  });
});

const TTL_MS = 60_000;

/** Deterministic harness: controllable clock, probe result, and generation. */
function createMemoHarness(initialComplete: boolean, ttlMs = TTL_MS) {
  let clock = 10_000;
  let complete = initialComplete;
  let generation = 0;

  const isComplete = vi.fn(() => complete);
  const getGeneration = vi.fn(() => generation);
  const memo = createSetupStateMemo(isComplete, getGeneration, ttlMs, () => clock);

  return {
    memo,
    isComplete,
    getGeneration,
    advance(ms: number) {
      clock += ms;
    },
    setComplete(value: boolean) {
      complete = value;
    },
    bumpGeneration() {
      generation += 1;
    },
  };
}

describe("createSetupStateMemo", () => {
  it("serves the cached value while the TTL is unexpired", () => {
    const harness = createMemoHarness(false);

    expect(harness.memo.read()).toBe(false);
    harness.setComplete(true); // the source changed, but the memo is still fresh
    harness.advance(TTL_MS - 1);

    expect(harness.memo.read()).toBe(false);
    expect(harness.isComplete).toHaveBeenCalledTimes(1);
  });

  it("recomputes once the TTL expires and observes false -> true", () => {
    const harness = createMemoHarness(false);

    expect(harness.memo.read()).toBe(false);

    harness.advance(TTL_MS - 1);
    expect(harness.memo.read()).toBe(false);
    expect(harness.isComplete).toHaveBeenCalledTimes(1);

    harness.setComplete(true);
    harness.advance(1); // exactly at the TTL boundary
    expect(harness.memo.read()).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);
  });

  it("bypass always recomputes and refreshes the stored value", () => {
    const harness = createMemoHarness(false);

    expect(harness.memo.read()).toBe(false);
    harness.setComplete(true);
    harness.advance(1_000);

    expect(harness.memo.read(true)).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);

    // The bypassed read re-stored the memo, so a normal read hits it again.
    expect(harness.memo.read()).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);
  });

  it("recomputes immediately when the generation changes inside the TTL", () => {
    const harness = createMemoHarness(false);

    expect(harness.memo.read()).toBe(false);
    harness.advance(1_000);
    harness.setComplete(true);
    harness.bumpGeneration();

    expect(harness.memo.read()).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);
  });

  it("restarts the TTL window when a generation bump forces a recompute", () => {
    const harness = createMemoHarness(false);

    expect(harness.memo.read()).toBe(false); // t = 0

    harness.advance(10_000);
    harness.bumpGeneration();
    harness.setComplete(true);
    expect(harness.memo.read()).toBe(true); // t = 10_000, fresh TTL window
    expect(harness.isComplete).toHaveBeenCalledTimes(2);

    harness.advance(TTL_MS - 1);
    expect(harness.memo.read()).toBe(true); // still inside the refreshed TTL
    expect(harness.isComplete).toHaveBeenCalledTimes(2);

    harness.advance(1);
    expect(harness.memo.read()).toBe(true); // now expired, probes again
    expect(harness.isComplete).toHaveBeenCalledTimes(3);
  });

  it("records the generation on a bypassed read", () => {
    const harness = createMemoHarness(false);

    expect(harness.memo.read(true)).toBe(false);
    harness.advance(1_000);
    harness.bumpGeneration();
    harness.setComplete(true);

    expect(harness.memo.read()).toBe(true);
    expect(harness.isComplete).toHaveBeenCalledTimes(2);
  });
});
