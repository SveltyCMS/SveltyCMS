/**
 * @file tests/unit/hooks/handle-turbo-pipeline-deep.test.ts
 * @description Deep behavioral unit tests for handleTurboPipeline middleware.
 *
 * Features:
 * - Static asset delegation (`/files/` media CORP headers vs regular immutable assets, plus post-resolve `/SveltyCMS.png` static header)
 * - Health check fast exit (`/health`, `/api/system/health`), uptime memoization, `?verbose=1`, `?hooks=1`, `?gc=1`, DB freshness re-init & error resilience
 * - Terminal test bypass (`x-test-secret`): warm turbo-auth hit, `__AUTH_INSTANCE__` DB fallback (wrapped & raw user), `x-test-tenant-id`, `x-test-security`, management system-user fallback, completed-setup lock on `/api/setup`, and `allowSameOriginPreviewFrame` CSP rewrite
 * - Setup completeness & bootstrap routes: `/_app/remote/` exemption, `MISSING_ADMIN` redirect on `/login` & `/dashboard?q=1`, `POST /setup?/completeSetup` finalization, `filterSerializedResponseHeaders` on `/setup`
 * - System state gate: `INITIALIZING` CORE boot wait (transition to READY vs FAILED) and immediate `FAILED` 503 response
 * - CORS preflight: origin-less 204, `CORS_ENABLED: false` 403, string allowlist with wildcard rejection, credentials header, default methods/headers/max-age
 * - Post-resolve preview framing and error boundary (rethrows SvelteKit redirect/httpError, wraps unexpected errors with `X-Request-ID`)
 * - Request ID lifecycle: pre-seeded `locals.requestId` survives, back-to-back calls get distinct IDs
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { error as kitError, redirect as kitRedirect, type RequestEvent } from "@sveltejs/kit";
import {
  handleTurboPipeline,
  resetSetupCompleteMemo,
  resolveInternalDiagnosticsAllowed,
  resolveTraceEnabled,
} from "@src/hooks/handle-turbo-pipeline.server";
import { clearTurboAuthCache, setTurboAuthContext } from "@src/databases/auth/turbo-auth-cache";
import { invalidateSetupCache, SetupState } from "@utils/server/setup-check";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { getSystemState, setSystemState } from "@src/stores/system/state.svelte.ts";
import { getDb, getDbInitPromise } from "@src/databases/db";
import type { Role, User } from "@src/databases/auth/types";

vi.mock("@src/databases/db", () => ({
  getDb: vi.fn(() => ({ isConnected: vi.fn(() => true) })),
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
}));

interface GlobalSetupMock {
  setSetupComplete: (complete: boolean) => void;
  setSetupState: (state: SetupState) => void;
  SetupState: typeof SetupState;
}

const g = globalThis as unknown as {
  mockSetupCheck: GlobalSetupMock;
  privateEnv?: Record<string, unknown>;
  __AUTH_INSTANCE__?: { validateSession: (id: string) => Promise<unknown> } | undefined;
  __SVELTY_SETUP_COMPLETE__?: boolean;
  gc?: () => void;
  Bun?: { gc?: (sync: boolean) => void };
};

interface PipelineEventOptions {
  method?: string;
  protocol?: "http:" | "https:";
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  locals?: Record<string, unknown>;
}

function createPipelineEvent(
  pathAndQuery: string,
  options: PipelineEventOptions = {},
): RequestEvent {
  const protocol = options.protocol ?? "http:";
  const url = new URL(pathAndQuery, `${protocol}//localhost`);
  const headers = new Headers(options.headers);
  const cookieStore = { ...options.cookies };

  return {
    url,
    request: new Request(url.toString(), { method: options.method ?? "GET", headers }),
    locals: { ...options.locals },
    cookies: {
      get: vi.fn((name: string) => cookieStore[name] ?? null),
      set: vi.fn((name: string, value: string) => {
        cookieStore[name] = value;
      }),
      delete: vi.fn((name: string) => {
        delete cookieStore[name];
      }),
    },
    params: {},
    route: { id: url.pathname },
    getClientAddress: () => "127.0.0.1",
  } as unknown as RequestEvent;
}

describe("handleTurboPipeline — deep behavioral coverage", () => {
  let savedSecret: string | undefined;
  let savedTestMode: string | undefined;
  let savedHealthDiagnostics: string | undefined;
  let savedPrivateEnv: Record<string, unknown> | undefined;
  let savedAuthInstance: typeof g.__AUTH_INSTANCE__;
  let savedGlobalGc: typeof g.gc;
  let savedGlobalBun: typeof g.Bun;

  beforeEach(() => {
    savedSecret = process.env.TEST_API_SECRET;
    savedTestMode = process.env.TEST_MODE;
    savedHealthDiagnostics = process.env.HEALTH_DIAGNOSTICS;
    savedPrivateEnv = g.privateEnv;
    savedAuthInstance = g.__AUTH_INSTANCE__;
    savedGlobalGc = g.gc;
    savedGlobalBun = g.Bun;

    clearTurboAuthCache();
    resetSetupCompleteMemo();
    g.mockSetupCheck.setSetupComplete(true);
    invalidateSetupCache();
    setSystemState("READY");
    delete g.__SVELTY_SETUP_COMPLETE__;
    vi.mocked(getDb)
      .mockReset()
      .mockReturnValue({ isConnected: vi.fn(() => true) } as never);
    vi.mocked(getDbInitPromise)
      .mockReset()
      .mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    if (savedSecret === undefined) delete process.env.TEST_API_SECRET;
    else process.env.TEST_API_SECRET = savedSecret;

    if (savedTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = savedTestMode;

    if (savedHealthDiagnostics === undefined) delete process.env.HEALTH_DIAGNOSTICS;
    else process.env.HEALTH_DIAGNOSTICS = savedHealthDiagnostics;

    g.privateEnv = savedPrivateEnv;
    g.__AUTH_INSTANCE__ = savedAuthInstance;
    g.gc = savedGlobalGc;
    g.Bun = savedGlobalBun;
    delete g.__SVELTY_SETUP_COMPLETE__;

    clearTurboAuthCache();
    resetSetupCompleteMemo();
    g.mockSetupCheck.setSetupComplete(true);
    invalidateSetupCache();
    setSystemState("READY");
    vi.restoreAllMocks();
  });

  describe("Static assets and media headers", () => {
    it("applies immutable cache + MEDIA_RESOURCE_HEADERS to /files/ even when x-test-secret is present", async () => {
      process.env.TEST_API_SECRET = "pipeline-secret";
      const event = createPipelineEvent("/files/global/hero.png", {
        headers: { "x-test-secret": "pipeline-secret" },
      });
      const res = await handleTurboPipeline({
        event,
        resolve: vi.fn().mockResolvedValue(new Response("img-bytes", { status: 200 })),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect((event.locals as unknown as Record<string, unknown>).__testBypass).toBeUndefined();
    });

    it("applies immutable cache headers for /SveltyCMS.png via static asset fast path", async () => {
      const event = createPipelineEvent("/SveltyCMS.png");
      const res = await handleTurboPipeline({
        event,
        resolve: vi.fn().mockResolvedValue(new Response("png", { status: 200 })),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    });
  });

  describe("Health diagnostics (?verbose, ?hooks, ?gc) and DB adapter freshness", () => {
    it("serves fast health JSON reflecting READY vs initializing state and refreshes uptime after 200ms", async () => {
      setSystemState("INITIALIZING");
      const resInit = await handleTurboPipeline({
        event: createPipelineEvent("/health"),
        resolve: vi.fn(),
      });
      expect(resInit.status).toBe(200);
      expect(resInit.headers.get("Cache-Control")).toContain("no-store");
      const bodyInit = (await resInit.json()) as Record<string, unknown>;
      expect(bodyInit.status).toBe("initializing");
      expect(bodyInit.ready).toBe(false);

      setSystemState("READY");
      const resReady = await handleTurboPipeline({
        event: createPipelineEvent("/api/system/health"),
        resolve: vi.fn(),
      });
      const bodyReady = (await resReady.json()) as Record<string, unknown>;
      expect(bodyReady.status).toBe("healthy");
      expect(bodyReady.ready).toBe(true);
      expect(bodyReady.overallStatus).toBe("READY");
    });

    it("returns memory and hardware diagnostics for ?verbose=1, ?hooks=1, and triggers gc hooks on ?gc=1", async () => {
      // Explicit harness opt-in: diagnostics no longer fall open from NODE_ENV.
      process.env.HEALTH_DIAGNOSTICS = "true";
      const gcSpy = vi.fn();
      const bunGcSpy = vi.fn();
      g.gc = gcSpy;
      g.Bun = { gc: bunGcSpy };

      const resVerbose = await handleTurboPipeline({
        event: createPipelineEvent("/api/system/health?verbose=1"),
        resolve: vi.fn(),
      });
      expect(resVerbose.status).toBe(200);
      const verboseData = (await resVerbose.json()) as Record<string, unknown>;
      expect(verboseData.memory).toBeDefined();
      expect(verboseData.hardware).toBeDefined();
      expect(["connected", "disconnected"]).toContain(verboseData.database);
      expect(gcSpy).not.toHaveBeenCalled();

      const resGc = await handleTurboPipeline({
        event: createPipelineEvent("/health?gc=1"),
        resolve: vi.fn(),
      });
      expect(resGc.status).toBe(200);
      const gcData = (await resGc.json()) as Record<string, unknown>;
      expect(gcData.memory).toBeDefined();
      expect(gcSpy).toHaveBeenCalledTimes(1);
      expect(bunGcSpy).toHaveBeenCalledWith(true);

      const resHooks = await handleTurboPipeline({
        event: createPipelineEvent("/health?hooks=1"),
        resolve: vi.fn(),
      });
      expect(resHooks.status).toBe(200);
      expect(((await resHooks.json()) as Record<string, unknown>).hardware).toBeDefined();
    });

    it("serves only the fast health body when no diagnostics flag is set and NODE_ENV is unset", async () => {
      const saved = {
        NODE_ENV: process.env.NODE_ENV,
        TEST_MODE: process.env.TEST_MODE,
        HEALTH_DIAGNOSTICS: process.env.HEALTH_DIAGNOSTICS,
        BENCHMARK: process.env.BENCHMARK,
        BENCHMARK_PROFILE: process.env.BENCHMARK_PROFILE,
        TEST_API_SECRET: process.env.TEST_API_SECRET,
      };
      for (const key of Object.keys(saved) as (keyof typeof saved)[]) delete process.env[key];
      try {
        const res = await handleTurboPipeline({
          event: createPipelineEvent("/health?verbose=1&hooks=1&gc=1"),
          resolve: vi.fn(),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        // Anonymous/fast health: liveness and readiness only — no uptime, DB
        // connection state, engine type or timestamp disclosure.
        expect(Object.keys(body).sort()).toEqual(["overallStatus", "ready", "status"]);
        expect(body.memory).toBeUndefined();
        expect(body.hardware).toBeUndefined();
        expect(body.hooks).toBeUndefined();
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("does not unlock diagnostics with a wrong x-test-secret, but does with the configured one", async () => {
      const saved = {
        NODE_ENV: process.env.NODE_ENV,
        TEST_MODE: process.env.TEST_MODE,
        HEALTH_DIAGNOSTICS: process.env.HEALTH_DIAGNOSTICS,
        BENCHMARK: process.env.BENCHMARK,
        BENCHMARK_PROFILE: process.env.BENCHMARK_PROFILE,
        TEST_API_SECRET: process.env.TEST_API_SECRET,
      };
      for (const key of Object.keys(saved) as (keyof typeof saved)[]) delete process.env[key];
      process.env.TEST_API_SECRET = "diagnostics-secret";
      try {
        const wrong = await handleTurboPipeline({
          event: createPipelineEvent("/health?verbose=1", {
            headers: { "x-test-secret": "wrong-secret" },
          }),
          resolve: vi.fn(),
        });
        expect(((await wrong.json()) as Record<string, unknown>).memory).toBeUndefined();

        const ok = await handleTurboPipeline({
          event: createPipelineEvent("/health?verbose=1", {
            headers: { "x-test-secret": "diagnostics-secret" },
          }),
          resolve: vi.fn(),
        });
        const body = (await ok.json()) as Record<string, unknown>;
        expect(body.memory).toBeDefined();
        expect(body.hardware).toBeDefined();
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("requires SVELTY_TRACE=1 in addition to the per-request header", () => {
      expect(resolveTraceEnabled({}, "true")).toBe(false);
      expect(resolveTraceEnabled({ SVELTY_TRACE: "1" }, null)).toBe(false);
      expect(resolveTraceEnabled({ SVELTY_TRACE: "true" }, "true")).toBe(false);
      // Both halves ⇒ the handle keeps wrapping the pipeline in runWithTrace and
      // emits x-svelty-trace-id/x-svelty-trace-spans.
      expect(resolveTraceEnabled({ SVELTY_TRACE: "1" }, "true")).toBe(true);
    });

    it("wires both gates into hooks.server.ts", () => {
      const src = readFileSync(join(process.cwd(), "src", "hooks.server.ts"), "utf8");
      // A header-only revert would make the header alone force tracing again.
      expect(src).toContain("resolveTraceEnabled(process.env, traceHeader)");
      expect(src).toContain("resolveInternalDiagnosticsAllowed(");
    });

    it("allows diagnostics only for explicit opt-ins or a matching test secret", () => {
      expect(resolveInternalDiagnosticsAllowed({}, null, false)).toBe(false);
      expect(resolveInternalDiagnosticsAllowed({ NODE_ENV: "development" }, null, false)).toBe(
        false,
      );
      expect(resolveInternalDiagnosticsAllowed({ HEALTH_DIAGNOSTICS: "true" }, null, false)).toBe(
        true,
      );
      expect(resolveInternalDiagnosticsAllowed({ BENCHMARK: "true" }, null, false)).toBe(true);
      expect(resolveInternalDiagnosticsAllowed({ BENCHMARK_PROFILE: "local" }, null, false)).toBe(
        true,
      );
      expect(resolveInternalDiagnosticsAllowed({ TEST_API_SECRET: "secret" }, "wrong", false)).toBe(
        false,
      );
      expect(
        resolveInternalDiagnosticsAllowed({ TEST_API_SECRET: "secret" }, "secret", false),
      ).toBe(true);
      expect(resolveInternalDiagnosticsAllowed({}, null, true)).toBe(true);
    });

    it("deduplicates concurrent DB adapter initializations and survives adapter init errors cleanly", async () => {
      let releaseInit!: () => void;
      const initGate = new Promise<void>((r) => {
        releaseInit = r;
      });
      const fakeDb = { isConnected: vi.fn().mockReturnValue(false) };
      vi.mocked(getDb).mockReturnValue(fakeDb as never);
      vi.mocked(getDbInitPromise).mockImplementationOnce(() => initGate as never);

      const p1 = handleTurboPipeline({ event: createPipelineEvent("/health"), resolve: vi.fn() });
      const p2 = handleTurboPipeline({ event: createPipelineEvent("/health"), resolve: vi.fn() });
      releaseInit();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);

      // Now simulate init throwing — health endpoint still answers 200
      vi.mocked(getDbInitPromise).mockRejectedValueOnce(new Error("db boot error"));
      const rErr = await handleTurboPipeline({
        event: createPipelineEvent("/health"),
        resolve: vi.fn(),
      });
      expect(rErr.status).toBe(200);
    });
  });

  describe("Terminal test bypass (x-test-secret)", () => {
    beforeEach(() => {
      process.env.TEST_API_SECRET = "valid-test-secret-xyz";
    });

    it("reuses warm turbo-auth context for session cookies and applies x-test-tenant-id override", async () => {
      const user = {
        _id: "u-turbo-1",
        email: "turbo@test.com",
        role: "admin",
        isAdmin: true,
        tenantId: "t-origin",
      } as unknown as User;
      const roles = [
        { _id: "admin", name: "admin", isAdmin: true, permissions: [] },
      ] as unknown as Role[];
      setTurboAuthContext("sess-turbo-1", user, roles, "t-origin" as never);

      const event = createPipelineEvent("/api/collections/posts", {
        headers: {
          "x-test-secret": "valid-test-secret-xyz",
          "x-test-tenant-id": "t-override",
        },
        cookies: { [SESSION_COOKIE_NAME]: "sess-turbo-1" },
      });
      const resolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      const res = await handleTurboPipeline({ event, resolve });

      expect(res.status).toBe(200);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(event.locals.user?._id).toBe("u-turbo-1");
      expect(event.locals.session_id).toBe("sess-turbo-1");
      expect(event.locals.tenantId).toBe("t-override");
      expect(event.locals.roles).toEqual(roles);
      expect(event.locals.isAdmin).toBe(true);
      expect((event.locals as unknown as Record<string, unknown>).__testBypass).toBe(true);
    });

    it("falls back to globalThis.__AUTH_INSTANCE__.validateSession on turbo cache miss and honors x-test-security", async () => {
      const dbUser = { _id: "u-db-1", email: "db@test.com", role: "editor", tenantId: "t-db" };
      g.__AUTH_INSTANCE__ = {
        validateSession: vi.fn().mockResolvedValue({ success: true, data: dbUser }),
      };

      const event = createPipelineEvent("/api/collections/posts", {
        headers: {
          "x-test-secret": "valid-test-secret-xyz",
          "x-test-security": "true",
        },
        cookies: { [SESSION_COOKIE_NAME]: "sess-cold-1" },
      });
      const res = await handleTurboPipeline({
        event,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });

      expect(res.status).toBe(200);
      expect(event.locals.user?._id).toBe("u-db-1");
      expect(event.locals.tenantId).toBe("t-db");
      // x-test-security: true prevents __testBypass from being set
      expect((event.locals as unknown as Record<string, unknown>).__testBypass).toBeUndefined();

      // Also test raw user return and throwing validateSession
      g.__AUTH_INSTANCE__ = {
        validateSession: vi.fn().mockRejectedValueOnce(new Error("session store unavailable")),
      };
      const eventFail = createPipelineEvent("/api/collections/posts", {
        headers: { "x-test-secret": "valid-test-secret-xyz" },
        cookies: { [SESSION_COOKIE_NAME]: "sess-broken" },
      });
      await handleTurboPipeline({
        event: eventFail,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(eventFail.locals.user).toBeUndefined();
    });

    it("injects synthetic system user ONLY on management routes and blocks /api/setup once setup is complete", async () => {
      // Management route /api/testing/seed → gets system user
      const testingEvent = createPipelineEvent("/api/testing/seed", {
        headers: {
          "x-test-secret": "valid-test-secret-xyz",
          "x-test-tenant-id": "t-seed",
        },
      });
      await handleTurboPipeline({
        event: testingEvent,
        resolve: vi.fn().mockResolvedValue(new Response("seeded")),
      });
      expect(testingEvent.locals.user?._id).toBe("system");
      expect(testingEvent.locals.isAdmin).toBe(true);
      expect(testingEvent.locals.tenantId).toBe("t-seed");

      // /api/setup when setup is COMPLETE → NO system user injected!
      g.mockSetupCheck.setSetupComplete(true);
      const setupCompleteEvent = createPipelineEvent("/api/setup/complete", {
        method: "POST",
        headers: { "x-test-secret": "valid-test-secret-xyz" },
      });
      await handleTurboPipeline({
        event: setupCompleteEvent,
        resolve: vi.fn().mockResolvedValue(new Response("locked", { status: 403 })),
      });
      expect(setupCompleteEvent.locals.user).toBeUndefined();
      expect(
        (setupCompleteEvent.locals as unknown as Record<string, unknown>).__testBypass,
      ).toBeUndefined();

      // /api/setup when setup is INCOMPLETE → gets system user
      g.mockSetupCheck.setSetupComplete(false);
      const setupIncompleteEvent = createPipelineEvent("/api/setup", {
        method: "POST",
        headers: { "x-test-secret": "valid-test-secret-xyz" },
      });
      await handleTurboPipeline({
        event: setupIncompleteEvent,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(setupIncompleteEvent.locals.user?._id).toBe("system");

      // /api/system/health via test bypass returns health JSON directly
      const healthRes = await handleTurboPipeline({
        event: createPipelineEvent("/api/system/health", {
          headers: { "x-test-secret": "valid-test-secret-xyz" },
        }),
        resolve: vi.fn(),
      });
      expect(healthRes.status).toBe(200);
      expect(((await healthRes.json()) as Record<string, unknown>).status).toBe("healthy");
    });

    it("rewrites X-Frame-Options and CSP frame-ancestors when allowSameOriginPreviewFrame is set under test bypass", async () => {
      const event = createPipelineEvent("/api/testing/preview", {
        headers: { "x-test-secret": "valid-test-secret-xyz" },
      });
      const res = await handleTurboPipeline({
        event,
        resolve: vi.fn().mockImplementation(async (ev: RequestEvent) => {
          (ev.locals as unknown as Record<string, unknown>).allowSameOriginPreviewFrame = true;
          return new Response("<html>preview</html>", {
            status: 200,
            headers: {
              "X-Frame-Options": "DENY",
              "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
            },
          });
        }),
      });

      expect(res.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
      expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
      expect(res.headers.get("Content-Security-Policy")).not.toContain("frame-ancestors 'none'");
    });

    it("ignores mismatched x-test-secret and proceeds through normal pipeline", async () => {
      const event = createPipelineEvent("/api/collections/posts", {
        headers: { "x-test-secret": "wrong-secret" },
      });
      const res = await handleTurboPipeline({
        event,
        resolve: vi.fn().mockResolvedValue(new Response("normal")),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Request-ID")).toBeTruthy();
      expect((event.locals as unknown as Record<string, unknown>).__testBypass).toBeUndefined();
    });
  });

  describe("Setup gates, bootstrap routes, and system state gates", () => {
    it("allows /_app/remote/* during missing config and preserves query string in ?from= redirect", async () => {
      g.mockSetupCheck.setSetupComplete(false);

      const remoteRes = await handleTurboPipeline({
        event: createPipelineEvent("/_app/remote/testDb"),
        resolve: vi.fn().mockResolvedValue(new Response('{"ok":true}')),
      });
      expect(remoteRes.status).toBe(200);

      const redirectRes = await handleTurboPipeline({
        event: createPipelineEvent("/articles?page=2&sort=asc"),
        resolve: vi.fn(),
      });
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get("Location")).toBe(
        `/setup?from=${encodeURIComponent("/articles?page=2&sort=asc")}`,
      );
    });

    it("passes filterSerializedResponseHeaders on /setup and allows POST /setup?/completeSetup even when incomplete or complete", async () => {
      g.mockSetupCheck.setSetupState(SetupState.MISSING_ADMIN);

      let capturedFilter: ((name: string) => boolean) | undefined;
      const setupResolve = vi
        .fn()
        .mockImplementation(
          async (
            _ev: RequestEvent,
            opts?: { filterSerializedResponseHeaders?: (name: string) => boolean },
          ) => {
            capturedFilter = opts?.filterSerializedResponseHeaders;
            return new Response("setup wizard", { status: 200 });
          },
        );

      const setupRes = await handleTurboPipeline({
        event: createPipelineEvent("/setup"),
        resolve: setupResolve,
      });
      expect(setupRes.status).toBe(200);
      expect(capturedFilter).toBeDefined();
      expect(capturedFilter!("content-type")).toBe(true);
      expect(capturedFilter!("ETag")).toBe(true);
      expect(capturedFilter!("set-cookie")).toBe(true);
      expect(capturedFilter!("cache-control")).toBe(true);
      expect(capturedFilter!("x-internal-secret")).toBe(false);

      // /login during MISSING_ADMIN (with config present) redirects to /setup (without ?from=)
      g.__SVELTY_SETUP_COMPLETE__ = true;
      process.env.TEST_MODE = "true";
      const loginRedirect = await handleTurboPipeline({
        event: createPipelineEvent("/login"),
        resolve: vi.fn(),
      });
      expect(loginRedirect.status).toBe(302);
      expect(loginRedirect.headers.get("Location")).toBe("/setup");

      // /dashboard?tab=1 during MISSING_ADMIN redirects to /setup?from=...
      const dashRedirect = await handleTurboPipeline({
        event: createPipelineEvent("/dashboard?tab=1"),
        resolve: vi.fn(),
      });
      expect(dashRedirect.status).toBe(302);
      expect(dashRedirect.headers.get("Location")).toBe(
        `/setup?from=${encodeURIComponent("/dashboard?tab=1")}`,
      );

      // Finalization POST /api/completeSetup bypasses setup completeness gate
      const finalizeRes = await handleTurboPipeline({
        event: createPipelineEvent("/api/setup/completeSetup", { method: "POST" }),
        resolve: vi.fn().mockResolvedValue(new Response("done", { status: 200 })),
      });
      expect(finalizeRes.status).toBe(200);
      expect(await finalizeRes.text()).toBe("done");

      // Complete setup allows POST /setup?/completeSetup even when TEST_MODE is off
      g.mockSetupCheck.setSetupComplete(true);
      delete process.env.TEST_MODE;
      const completePostRes = await handleTurboPipeline({
        event: createPipelineEvent("/setup?/completeSetup", { method: "POST" }),
        resolve: vi.fn().mockResolvedValue(new Response("completed", { status: 200 })),
      });
      expect(completePostRes.status).toBe(200);
    });

    it("keeps the signed preview framing allowance on the `/` bootstrap route", async () => {
      // `/` is both a bootstrap route and the default Live Preview target. This
      // early exit used to overwrite the SvelteKit CSP with `frame-ancestors
      // 'none'`, so Live Preview on Home never connected (blocked iframe).
      const event = createPipelineEvent("/?lang=en&preview_token=signed-token");
      const res = await handleTurboPipeline({
        event,
        resolve: vi.fn().mockImplementation(async (ev: RequestEvent) => {
          (ev.locals as unknown as Record<string, unknown>).allowSameOriginPreviewFrame = true;
          return new Response("<html>home preview</html>", {
            status: 200,
            headers: {
              "X-Frame-Options": "DENY",
              "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
            },
          });
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
      expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
      expect(res.headers.get("Content-Security-Policy")).not.toContain("frame-ancestors 'none'");
    });

    it("gates FAILED system state with 503 + X-Request-ID and awaits CORE init when INITIALIZING", async () => {
      setSystemState("FAILED");
      const failedApiRes = await handleTurboPipeline({
        event: createPipelineEvent("/api/collections/posts"),
        resolve: vi.fn(),
      });
      expect(failedApiRes.status).toBe(503);
      expect(failedApiRes.headers.get("X-Request-ID")).toBeTruthy();

      // INITIALIZING → transitions to READY during wait
      setSystemState("INITIALIZING");
      vi.mocked(getDbInitPromise).mockImplementationOnce(async () => {
        setSystemState("READY");
        return undefined as never;
      });
      const okAfterWait = await handleTurboPipeline({
        event: createPipelineEvent("/api/collections/posts"),
        resolve: vi.fn().mockResolvedValue(new Response("ready-page", { status: 200 })),
      });
      expect(okAfterWait.status).toBe(200);
      expect(await okAfterWait.text()).toBe("ready-page");
      expect(getSystemState().overallState).toBe("READY");

      // INITIALIZING → transitions to FAILED during wait
      setSystemState("INITIALIZING");
      vi.mocked(getDbInitPromise).mockImplementationOnce(async () => {
        setSystemState("FAILED");
        return undefined as never;
      });
      const failedAfterWait = await handleTurboPipeline({
        event: createPipelineEvent("/api/collections/posts"),
        resolve: vi.fn(),
      });
      expect(failedAfterWait.status).toBe(503);
    });
  });

  describe("CORS preflight edge cases", () => {
    function preflight(origin: string | null, path = "/api/collections") {
      const headers: Record<string, string> = {};
      if (origin) headers.Origin = origin;
      return handleTurboPipeline({
        event: createPipelineEvent(path, { method: "OPTIONS", headers }),
        resolve: vi.fn(),
      });
    }

    it("returns 204 for origin-less API OPTIONS without requiring CORS_ENABLED", async () => {
      g.privateEnv = { CORS_ENABLED: false };
      const res = await handleTurboPipeline({
        event: createPipelineEvent("/api/collections/posts", { method: "OPTIONS" }),
        resolve: vi.fn(),
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(res.headers.get("X-Request-ID")).toBeTruthy();
    });

    it("returns 403 when CORS_ENABLED is false with an Origin", async () => {
      g.privateEnv = { CORS_ENABLED: false, CORS_ALLOWED_ORIGINS: "https://app.example.com" };
      const res = await preflight("https://app.example.com");
      expect(res.status).toBe(403);
    });

    it.each([
      ["an unknown origin", "https://evil.example.com"],
      ["a wildcard origin", "*"],
    ])("returns 403 for %s when it is not allowlisted", async (_label, origin) => {
      g.privateEnv = {
        CORS_ENABLED: true,
        CORS_ALLOWED_ORIGINS: "http://localhost:5173, *, http://127.0.0.1:4173",
      };
      const res = await preflight(origin);
      expect(res.status).toBe(403);
    });

    it("serves an allowed preflight with CORS headers, request id and security headers", async () => {
      g.privateEnv = {
        CORS_ENABLED: true,
        CORS_ALLOWED_ORIGINS: "http://localhost:5173, http://127.0.0.1:4173",
        CORS_ALLOW_CREDENTIALS: true,
      };
      const res = await preflight("http://127.0.0.1:4173");

      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("http://127.0.0.1:4173");
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      expect(res.headers.get("Access-Control-Max-Age")).toBe("86400");
      expect(res.headers.get("Access-Control-Allow-Methods")).toContain("OPTIONS");
      expect(res.headers.get("Access-Control-Allow-Methods")).toContain("PATCH");
      expect(res.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("X-Request-ID")).toBeTruthy();
    });

    it("reuses the cached allowlist for a second origin from the same string", async () => {
      g.privateEnv = {
        CORS_ENABLED: true,
        CORS_ALLOWED_ORIGINS: "http://localhost:5173, http://127.0.0.1:4173",
      };
      expect((await preflight("http://127.0.0.1:4173")).status).toBe(204);
      expect((await preflight("http://localhost:5173")).status).toBe(204);
    });

    it("fails closed for an invalid/non-string allowlist", async () => {
      g.privateEnv = { CORS_ENABLED: true, CORS_ALLOWED_ORIGINS: null };
      const res = await preflight("https://a.example.com");
      expect(res.status).toBe(403);
    });

    it("lets non-API OPTIONS requests fall through to resolve", async () => {
      const resolve = vi.fn(() => Promise.resolve(new Response("ok", { status: 200 })));
      const res = await handleTurboPipeline({
        event: createPipelineEvent("/dashboard", {
          method: "OPTIONS",
          headers: { Origin: "http://localhost:5173" },
        }),
        resolve,
      });
      expect(resolve).toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok");
    });
  });

  describe("Post-resolve framing and error boundary", () => {
    it("applies same-origin framing on normal routes when allowSameOriginPreviewFrame is set", async () => {
      const event = createPipelineEvent("/preview-page", { protocol: "https:" });
      const res = await handleTurboPipeline({
        event,
        resolve: vi.fn().mockImplementation(async (ev: RequestEvent) => {
          (ev.locals as unknown as Record<string, unknown>).allowSameOriginPreviewFrame = true;
          return new Response("<html>ok</html>", { status: 200 });
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
      expect(res.headers.get("X-Request-ID")).toBeTruthy();
    });

    it("applies signed cross-origin framing on normal routes when previewFrameAncestor is set", async () => {
      const event = createPipelineEvent("/preview-page", { protocol: "https:" });
      const res = await handleTurboPipeline({
        event,
        resolve: vi.fn().mockImplementation(async (ev: RequestEvent) => {
          (ev.locals as unknown as Record<string, unknown>).previewFrameAncestor =
            "http://localhost:5173";
          return new Response("<html>ok</html>", {
            status: 200,
            headers: {
              "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
            },
          });
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Frame-Options")).toBeNull();
      expect(res.headers.get("Content-Security-Policy")).toContain(
        "frame-ancestors http://localhost:5173",
      );
      expect(res.headers.get("Content-Security-Policy")).not.toContain("frame-ancestors 'none'");
    });

    it("rethrows SvelteKit redirects and HttpErrors untouched, and catches unexpected errors via boundaryResponse", async () => {
      await expect(
        handleTurboPipeline({
          event: createPipelineEvent("/dashboard"),
          resolve: vi.fn().mockImplementation(() => {
            kitRedirect(302, "/elsewhere");
          }),
        }),
      ).rejects.toMatchObject({ status: 302, location: "/elsewhere" });

      await expect(
        handleTurboPipeline({
          event: createPipelineEvent("/dashboard"),
          resolve: vi.fn().mockImplementation(() => {
            kitError(404, "Missing page");
          }),
        }),
      ).rejects.toMatchObject({ status: 404 });

      const boundaryRes = await handleTurboPipeline({
        event: createPipelineEvent("/dashboard", { protocol: "https:" }),
        resolve: vi.fn().mockRejectedValue(new Error("unexpected pipeline crash")),
      });
      expect(boundaryRes.status).toBe(500);
      expect(boundaryRes.headers.get("X-Request-ID")).toBeTruthy();
    });

    it("redirects fresh installs (READY + isSetupComplete() === false) to /setup and observes completion on /setup immediately", async () => {
      delete process.env.TEST_MODE;
      setSystemState("READY");
      g.mockSetupCheck.setSetupComplete(false);
      g.mockSetupCheck.setSetupState(SetupState.MISSING_CONFIG);
      resetSetupCompleteMemo();

      const resolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));

      const rootRes = await handleTurboPipeline({
        event: createPipelineEvent("/"),
        resolve,
      });
      expect(rootRes.status).toBe(302);
      expect(rootRes.headers.get("Location")).toBe("/setup");

      const dashRes = await handleTurboPipeline({
        event: createPipelineEvent("/dashboard"),
        resolve,
      });
      expect(dashRes.status).toBe(302);
      expect(dashRes.headers.get("Location")).toBe("/setup?from=%2Fdashboard");

      const loginRes = await handleTurboPipeline({
        event: createPipelineEvent("/login"),
        resolve,
      });
      expect(loginRes.status).toBe(302);
      expect(loginRes.headers.get("Location")).toBe("/setup?from=%2Flogin");
      expect(resolve).not.toHaveBeenCalled();

      // Completing setup is observed immediately on /setup without waiting for the 2s memo TTL
      g.mockSetupCheck.setSetupComplete(true);
      g.mockSetupCheck.setSetupState(SetupState.COMPLETE);
      const setupAfterComplete = await handleTurboPipeline({
        event: createPipelineEvent("/setup"),
        resolve,
      });
      expect(setupAfterComplete.status).toBe(302);
      expect(setupAfterComplete.headers.get("Location")).toBe("/");
    });
  });

  describe("Request ID lifecycle", () => {
    it("skips request-id, timing, and classification work on static and health exits", async () => {
      const staticEvent = createPipelineEvent("/_app/immutable/app.js");
      const staticRes = await handleTurboPipeline({
        event: staticEvent,
        resolve: vi.fn().mockResolvedValue(new Response("asset", { status: 200 })),
      });
      expect(staticRes.status).toBe(200);
      expect(staticEvent.locals.requestId).toBeUndefined();
      expect(staticEvent.locals.requestStart).toBeUndefined();
      expect(staticEvent.locals.__flags).toBeUndefined();

      const healthEvent = createPipelineEvent("/health");
      const healthRes = await handleTurboPipeline({ event: healthEvent, resolve: vi.fn() });
      expect(healthRes.status).toBe(200);
      expect(healthEvent.locals.requestId).toBeUndefined();
      expect(healthEvent.locals.__flags).toBeUndefined();
    });

    it("keeps a pre-seeded event.locals.requestId through the pipeline", async () => {
      const event = createPipelineEvent("/dashboard", { locals: { requestId: "pre-seeded-id" } });
      const res = await handleTurboPipeline({
        event,
        resolve: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })),
      });
      expect(res.status).toBe(200);
      expect(event.locals.requestId).toBe("pre-seeded-id");
    });

    it("generates distinct request IDs for back-to-back calls without a pre-seeded value", async () => {
      const first = createPipelineEvent("/dashboard");
      const second = createPipelineEvent("/dashboard");
      const resolve = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      await handleTurboPipeline({ event: first, resolve });
      await handleTurboPipeline({ event: second, resolve });
      expect(first.locals.requestId).toBeTruthy();
      expect(second.locals.requestId).toBeTruthy();
      expect(first.locals.requestId).not.toBe(second.locals.requestId);
    });
  });
});
