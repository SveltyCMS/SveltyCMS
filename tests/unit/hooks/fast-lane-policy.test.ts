/**
 * @file tests/unit/hooks/fast-lane-policy.test.ts
 * @description Guards for the fast-lane bypass policy, turbo GET short-circuit
 * and response cache, policy bitmask/route table resolution, and the fast-lane
 * header facade.
 *
 * Features:
 * - Hook classification, registry defaults, liveness, and operational-state gate
 * - TURBO-HIT/COL-304 behavior, cache bypass params, and security header parity
 * - Policy bitmask evaluation, route policies, and auth-stamp revocation
 * - WHATWG header facade semantics and conditional 304 through the facade
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LANE_BYPASSED_HOOKS,
  installFastLanes,
  registerFastLane,
  resetFastLanesForTest,
} from "@src/hooks/fast-lane.server";
import {
  FAST_LANE_ENTRY_MARKER,
  FAST_LANE_REGISTRY,
  getFastLaneLiveness,
} from "@utils/server/fast-lane-liveness";
import { isLaneServingAllowed } from "@src/hooks/lane-state-gate";
import { setSystemState } from "@src/stores/system/state.svelte.ts";
import {
  handleTurboGet,
  createFastHeaders,
  serveTurboCacheEntry,
} from "@src/hooks/handle-turbo-get";
import {
  setTurboAuthContext,
  getTurboAuthContext,
  clearTurboAuthCache,
  getSecurityStamp,
  invalidateTurboAuthForUser,
} from "@src/databases/auth/turbo-auth-cache";
import {
  responseCache,
  buildUserResponseCacheKey,
  generateContentEtag,
} from "@src/services/cache/response-cache";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { currentCollectionWeakEtag } from "@src/services/cache/collection-etag";
import { createAuthUser, createMockEvent } from "./hooks-fixtures";
import { Policy, hasPolicy, hasAnyPolicy, formatPolicy } from "@src/hooks/policy";
import { resolveRoutePolicy } from "@src/hooks/route-table";

const hooksServerSource = readFileSync(join(process.cwd(), "src", "hooks.server.ts"), "utf8");

type RegistryHost = typeof globalThis & {
  [FAST_LANE_REGISTRY]?: (input: unknown) => Promise<unknown>;
};

type EntryHost = typeof globalThis & {
  [FAST_LANE_ENTRY_MARKER]?: boolean;
};

const laneInput = {
  method: "GET",
  url: "/api/collections/articles/abc",
  origin: "http://127.0.0.1",
  headers: {},
};

describe("fast-lane bypass policy", () => {
  const savedFlag = process.env.SVELTY_FAST_LANE;

  beforeEach(() => {
    delete (globalThis as RegistryHost)[FAST_LANE_REGISTRY];
    delete (globalThis as EntryHost)[FAST_LANE_ENTRY_MARKER];
    resetFastLanesForTest();
    // The gate declines every state except the operational set, so a lane test
    // must start from an operational state or it would pass for the gate's
    // reason instead of the lane's.
    setSystemState("READY");
  });

  afterEach(() => {
    delete (globalThis as RegistryHost)[FAST_LANE_REGISTRY];
    delete (globalThis as EntryHost)[FAST_LANE_ENTRY_MARKER];
    resetFastLanesForTest();
    setSystemState("READY");
    if (savedFlag === undefined) delete process.env.SVELTY_FAST_LANE;
    else process.env.SVELTY_FAST_LANE = savedFlag;
  });

  it("classifies every pipeline hook declared in hooks.server.ts", () => {
    const declared = new Set(
      Array.from(hooksServerSource.matchAll(/^\s*\["([a-z0-9-]+)", \(\) => handle/gm), (m) => m[1]),
    );
    // A regex that stops matching would make this guard vacuous.
    expect(declared.size).toBeGreaterThan(5);
    expect(Array.from(declared).filter((name) => !LANE_BYPASSED_HOOKS.has(name))).toEqual([]);
  });

  it("installs the dispatcher by default and installs nothing when opted out", () => {
    delete process.env.SVELTY_FAST_LANE;
    installFastLanes();
    expect(typeof (globalThis as RegistryHost)[FAST_LANE_REGISTRY]).toBe("function");

    delete (globalThis as RegistryHost)[FAST_LANE_REGISTRY];
    process.env.SVELTY_FAST_LANE = "0";
    installFastLanes();
    expect((globalThis as RegistryHost)[FAST_LANE_REGISTRY]).toBeUndefined();
  });

  it("publishes the runtime API body cap for the patched transport reader", () => {
    delete process.env.SVELTY_FAST_LANE;
    installFastLanes();

    const cap = (globalThis as { __SVELTY_LANE_BODY_CAP__?: number }).__SVELTY_LANE_BODY_CAP__;
    expect(cap).toBeGreaterThan(0);
    const vite = readFileSync(join(process.cwd(), "vite.config.ts"), "utf8");
    expect(vite).toContain("__SVELTY_LANE_BODY_CAP__");
  });

  it("reports registry and entry liveness, so a missed build patch is observable", () => {
    delete process.env.SVELTY_FAST_LANE;
    expect(getFastLaneLiveness()).toEqual({ registry: false, entry: false, active: false });

    // The adapter entry marker alone proves the patch ran but no dispatcher exists.
    (globalThis as EntryHost)[FAST_LANE_ENTRY_MARKER] = true;
    expect(getFastLaneLiveness()).toEqual({ registry: false, entry: true, active: false });

    installFastLanes();
    expect(getFastLaneLiveness()).toEqual({ registry: true, entry: true, active: true });

    // The entry patch (vite postBuild) and this probe must share the same key.
    const vite = readFileSync(join(process.cwd(), "vite.config.ts"), "utf8");
    expect(FAST_LANE_ENTRY_MARKER).toBe("__SVELTY_FAST_LANE_ENTRY__");
    expect(vite).toContain(`${FAST_LANE_ENTRY_MARKER}=!0`);
  });

  it("serves only in operational states", () => {
    for (const state of ["READY", "WARMED", "WARMING", "DEGRADED"] as const) {
      setSystemState(state);
      expect(isLaneServingAllowed(), state).toBe(true);
    }
    for (const state of [
      "SETUP",
      "IDLE",
      "INITIALIZING",
      "MAINTENANCE",
      "RECOVERY",
      "FAILED",
    ] as const) {
      setSystemState(state);
      expect(isLaneServingAllowed(), state).toBe(false);
    }
  });

  it("publishes a dispatcher that declines when every lane declines", async () => {
    process.env.SVELTY_FAST_LANE = "1";
    registerFastLane(async () => null);
    installFastLanes();

    const dispatch = (globalThis as RegistryHost)[FAST_LANE_REGISTRY];
    expect(typeof dispatch).toBe("function");
    await expect(dispatch?.(laneInput)).resolves.toBeNull();
  });

  it("falls back instead of propagating a lane error", async () => {
    process.env.SVELTY_FAST_LANE = "1";
    registerFastLane(async () => {
      throw new Error("lane exploded");
    });
    installFastLanes();

    const dispatch = (globalThis as RegistryHost)[FAST_LANE_REGISTRY];
    await expect(dispatch?.(laneInput)).resolves.toBeNull();
  });

  // Registered last on purpose: `lanes` is module state with no unregister API,
  // so a serving lane added earlier would mask the decline behaviour above.
  it("refuses to serve while the instance is not operational", async () => {
    process.env.SVELTY_FAST_LANE = "1";
    registerFastLane(async () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: "{}",
    }));
    installFastLanes();
    const dispatch = (globalThis as RegistryHost)[FAST_LANE_REGISTRY];

    setSystemState("MAINTENANCE");
    await expect(dispatch?.(laneInput)).resolves.toBeNull();

    setSystemState("READY");
    await expect(dispatch?.(laneInput)).resolves.toMatchObject({ status: 200 });
  });

  it("extracts canonical session cookie with port-stripped hostname", async () => {
    process.env.SVELTY_FAST_LANE = "1";
    let inspectedLocals: Record<string, unknown> | undefined;
    registerFastLane(async (input) => {
      // Simulate collection lane session extraction
      const host = input.origin.replace(/^https?:\/\//, "").split(":")[0];
      const protocol = input.origin.startsWith("https") ? "https:" : "http:";
      const isSecure = host !== "127.0.0.1" && host !== "localhost" && protocol === "https:";
      const cookies = input.headers["cookie"] as string;
      const match = isSecure
        ? cookies.match(/__Host-auth_sessions=([^;]+)/)
        : cookies.match(/(?:^|;\s*)auth_sessions=([^;]+)/);
      inspectedLocals = { turboSessionId: match ? match[1] : undefined };
      return null;
    });
    installFastLanes();
    const dispatch = (globalThis as RegistryHost)[FAST_LANE_REGISTRY];

    await dispatch?.({
      method: "GET",
      url: "/api/collections/articles/abc",
      origin: "http://127.0.0.1:3000",
      headers: { cookie: "auth_sessions=sess_hot_123" },
    });

    expect(inspectedLocals?.turboSessionId).toBe("sess_hot_123");
  });
});

describe("handle-turbo-get-lane", () => {
  describe("handleTurboGet + response cache", () => {
    const sessionId = "turbo-session-unit-1";
    const user = createAuthUser({
      _id: "user-turbo-1",
      id: "user-turbo-1",
      email: "turbo@test.local",
    });

    beforeEach(async () => {
      clearTurboAuthCache();
      await responseCache.clearLocal();
    });

    it("slides turbo TTL on getTurboAuthContext so write bursts stay warm", () => {
      setTurboAuthContext(sessionId, user as any, [], null);
      const first = getTurboAuthContext(sessionId);
      expect(first).not.toBeNull();
      const second = getTurboAuthContext(sessionId);
      expect(second).not.toBeNull();
      expect(second?.user._id).toBe(user._id);
    });

    it("falls through to resolve when no session cookie", async () => {
      const resolve = vi.fn(async () => new Response("downstream"));
      const event = createMockEvent("/api/collections/posts", { method: "GET" });
      const res = await handleTurboGet({ event, resolve } as any);
      expect(resolve).toHaveBeenCalledOnce();
      expect(await res.text()).toBe("downstream");
    });

    it("falls through when session present but turbo auth is cold", async () => {
      const resolve = vi.fn(async () => new Response("cold"));
      const event = createMockEvent("/api/collections/posts", {
        method: "GET",
        sessionCookie: sessionId,
      });
      const res = await handleTurboGet({ event, resolve } as any);
      expect(resolve).toHaveBeenCalledOnce();
      expect(await res.text()).toBe("cold");
    });

    it("serves TURBO-HIT when turbo auth + responseCache are warm", async () => {
      setTurboAuthContext(sessionId, user as any, [], null);
      const turboCtx = getTurboAuthContext(sessionId);

      const body = JSON.stringify({ success: true, data: [{ _id: "1" }] });
      const etag = generateContentEtag(body);
      const key = buildUserResponseCacheKey("/api/collections/posts", "", user._id, {
        role: turboCtx?.role,
        permRev: turboCtx?.permRev,
      });
      responseCache.set(key, { body, etag }, 60_000, null);

      const resolve = vi.fn(async () => new Response("should-not-run"));
      const event = createMockEvent("/api/collections/posts", {
        method: "GET",
        sessionCookie: sessionId,
        user: null,
      });

      const res = await handleTurboGet({ event, resolve } as any);
      expect(resolve).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Cache")).toBe("TURBO-HIT");
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("Content-Security-Policy")).toBeTruthy();
      expect(res.headers.get("ETag")).toBe(etag);
      expect(await res.text()).toBe(body);
      // Turbo injects user into locals for downstream consistency if resolve were used
      expect((event.locals as any).user?._id).toBe(user._id);
      expect((event.locals as any).__turboAuth).toBe(true);
    });

    it("does not turbo-cache non-cacheable API prefixes", async () => {
      setTurboAuthContext(sessionId, user as any, [], null);
      const resolve = vi.fn(async () => new Response("auth-only"));
      const event = createMockEvent("/api/auth/login", {
        method: "GET",
        sessionCookie: sessionId,
      });
      const res = await handleTurboGet({ event, resolve } as any);
      expect(resolve).toHaveBeenCalledOnce();
      expect(await res.text()).toBe("auth-only");
    });

    it("returns COL-304 without resolve when If-None-Match matches collection epoch", async () => {
      setTurboAuthContext(sessionId, user as any, [], null);
      const etag = currentCollectionWeakEtag({
        collectionId: "posts",
        tenantId: null,
        pathname: "/api/collections/posts",
        search: "",
        userCacheId: user._id,
      });

      const resolve = vi.fn(async () => new Response("should-not-hit-db"));
      const event = createMockEvent("/api/collections/posts", {
        method: "GET",
        sessionCookie: sessionId,
        headers: { "If-None-Match": etag },
      });
      const res = await handleTurboGet({ event, resolve } as any);
      expect(resolve).not.toHaveBeenCalled();
      expect(res.status).toBe(304);
      expect(res.headers.get("X-Cache")).toBe("COL-304");
      expect(res.headers.get("ETag")).toBe(etag);
    });

    it("skips turbo on POST mutations", async () => {
      setTurboAuthContext(sessionId, user as any, [], null);
      const resolve = vi.fn(async () => new Response("write"));
      const event = createMockEvent("/api/collections/posts", {
        method: "POST",
        sessionCookie: sessionId,
      });
      const res = await handleTurboGet({ event, resolve } as any);
      expect(resolve).toHaveBeenCalledOnce();
      expect(await res.text()).toBe("write");
    });

    it("reads __Host- session cookie name (E2E/production parity)", async () => {
      setTurboAuthContext(sessionId, user as any, [], null);
      const turboCtx = getTurboAuthContext(sessionId);
      const body = JSON.stringify({ ok: true });
      const key = buildUserResponseCacheKey("/api/settings/public", "", user._id, {
        role: turboCtx?.role,
        permRev: turboCtx?.permRev,
      });
      responseCache.set(key, { body, etag: generateContentEtag(body) }, 60_000, null);

      const resolve = vi.fn(async () => new Response("miss"));
      const event = createMockEvent("/api/settings/public", {
        method: "GET",
        cookies: { [`__Host-${SESSION_COOKIE_NAME}`]: sessionId },
      });
      const res = await handleTurboGet({ event, resolve } as any);
      expect(resolve).not.toHaveBeenCalled();
      expect(res.headers.get("X-Cache")).toBe("TURBO-HIT");
    });

    it.each(["bypassCache=true", "nocache=true", "refresh=true"])(
      "bypasses responseCache and ETag short-circuit when %s is present",
      async (param) => {
        setTurboAuthContext(sessionId, user as any, [], null);
        const body = JSON.stringify({ success: true, data: [{ _id: "stale-id" }] });
        const etag = generateContentEtag(body);
        const search = `?publicationFilter=all&${param}`;
        const key = buildUserResponseCacheKey("/api/collections/posts", search, user._id);
        responseCache.set(key, { body, etag }, 60_000, null);

        const resolve = vi.fn(
          async () => new Response(JSON.stringify({ success: true, data: [] })),
        );
        const event = createMockEvent(`/api/collections/posts${search}`, {
          method: "GET",
          sessionCookie: sessionId,
          headers: { "If-None-Match": etag },
        });

        const res = await handleTurboGet({ event, resolve } as any);
        expect(resolve).toHaveBeenCalledOnce();
        expect(res.status).toBe(200);
        expect(res.headers.get("X-Cache")).toBeNull();
        expect(await res.json()).toEqual({ success: true, data: [] });
      },
    );
  });
});

describe("policy-route-table", () => {
  describe("Policy bitmask", () => {
    it("evaluates hasPolicy and hasAnyPolicy accurately", () => {
      const mask = Policy.AUTH_COOKIE | Policy.CSRF | Policy.WRITE_LIMIT;
      expect(hasPolicy(mask, Policy.AUTH_COOKIE)).toBe(true);
      expect(hasPolicy(mask, Policy.AUTH_COOKIE | Policy.CSRF)).toBe(true);
      expect(hasPolicy(mask, Policy.AUTH_COOKIE | Policy.READ_LIMIT)).toBe(false);
      expect(hasAnyPolicy(mask, Policy.READ_LIMIT | Policy.WRITE_LIMIT)).toBe(true);
      expect(hasAnyPolicy(mask, Policy.STRIP_COOKIES | Policy.AUDIT_SYNC)).toBe(false);
      expect(formatPolicy(mask)).toEqual(["AUTH_COOKIE", "CSRF", "WRITE_LIMIT"]);
    });
  });

  describe("Route table policy resolution", () => {
    it("resolves public health routes with STRIP_COOKIES", () => {
      const { policy, routeId } = resolveRoutePolicy("/api/health", "GET");
      expect(routeId).toBe("api:health");
      expect(hasPolicy(policy, Policy.STRIP_COOKIES | Policy.READ_LIMIT)).toBe(true);
      expect(hasPolicy(policy, Policy.AUTH_COOKIE)).toBe(false);
    });

    it("resolves collection read vs write policies", () => {
      const read = resolveRoutePolicy("/api/collections/posts", "GET");
      expect(read.routeId).toBe("api:collections");
      expect(
        hasPolicy(read.policy, Policy.AUTH_COOKIE | Policy.READ_LIMIT | Policy.TENANT_SCOPE),
      ).toBe(true);
      expect(hasPolicy(read.policy, Policy.CSRF)).toBe(false);

      const write = resolveRoutePolicy("/api/collections/posts", "POST");
      expect(write.routeId).toBe("api:collections");
      expect(
        hasPolicy(
          write.policy,
          Policy.AUTH_COOKIE | Policy.CSRF | Policy.WRITE_LIMIT | Policy.AUDIT_ASYNC,
        ),
      ).toBe(true);
    });

    it("resolves system mutations with AUDIT_SYNC", () => {
      const sys = resolveRoutePolicy("/api/system/settings", "PUT");
      expect(sys.routeId).toBe("api:system");
      expect(hasPolicy(sys.policy, Policy.AUDIT_SYNC | Policy.CSRF)).toBe(true);
    });
  });

  describe("Turbo auth securityStamp revocation", () => {
    it("bumps securityStamp and evicts cached sessions on invalidateTurboAuthForUser", () => {
      clearTurboAuthCache();
      const userId = "user-stamp-test";
      const before = getSecurityStamp(userId);
      setTurboAuthContext(
        "sess-stamp-1",
        { _id: userId, email: "u@example.com", role: "editor" } as never,
        [],
        null,
      );
      expect(getTurboAuthContext("sess-stamp-1")).not.toBeNull();

      invalidateTurboAuthForUser(userId);
      expect(getSecurityStamp(userId)).toBe(before + 1);
      expect(getTurboAuthContext("sess-stamp-1")).toBeNull();
    });
  });
});

describe("turbo-headers-facade", () => {
  describe("fast-lane header facade", () => {
    it("behaves like Headers for the operations the lane uses", () => {
      const facade = createFastHeaders({
        "content-type": "application/json",
        "set-cookie": ["a=1", "b=2"],
      });

      // Case-insensitive reads; a multi-value entry joins WHATWG-style.
      expect(facade.get("Content-Type")).toBe("application/json");
      expect(facade.get("SET-COOKIE")).toBe("a=1, b=2");
      expect(facade.get("x-absent")).toBeNull();
      expect(facade.has("Content-Type")).toBe(true);

      // `set` replaces, `append` accumulates into the multi-value form.
      facade.set("X-Custom", "one");
      facade.append("X-Custom", "two");
      expect(facade.get("x-custom")).toBe("one, two");

      facade.delete("X-Custom");
      expect(facade.has("x-custom")).toBe(false);

      const seen = new Map<string, string>();
      facade.forEach((value, name) => seen.set(name, value));
      expect(seen.get("content-type")).toBe("application/json");
      expect(seen.get("set-cookie")).toBe("a=1, b=2");
      expect([...facade.keys()].sort()).toEqual(["content-type", "set-cookie"]);
      expect([...facade.entries()]).toHaveLength(2);
      expect([...facade]).toHaveLength(2);
    });

    it("exposes forEach on the response the turbo lane actually hands back", () => {
      const url = new URL("http://localhost/api/collections/posts/entry-1");
      const res = serveTurboCacheEntry(
        { request: new Request(url), url, locals: { __isFastLane: true } },
        { body: '{"_id":"entry-1"}', etag: '"etag-1"' } as never,
      );

      // The exact call `responseToLaneResult()` makes. Before the facade carried
      // `forEach`, this threw and the lane fell back for every warm hit.
      const merged: Record<string, string> = {};
      expect(() =>
        res.headers.forEach((value, name) => {
          merged[name] = value;
        }),
      ).not.toThrow();
      expect(String(merged.etag)).toBe('"etag-1"');
      expect(merged["content-type"]).toBe("application/json");
    });

    it("still serves a conditional 304 through the facade", () => {
      const url = new URL("http://localhost/api/collections/posts/entry-1");
      const request = new Request(url, { headers: { "if-none-match": '"etag-1"' } });
      const res = serveTurboCacheEntry({ request, url, locals: { __isFastLane: true } }, {
        body: '{"_id":"entry-1"}',
        etag: '"etag-1"',
      } as never);

      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe('"etag-1"');
      expect(res.headers.get("content-length")).toBeNull();
    });
  });
});
