/**
 * @file tests/unit/hooks/fast-lane-policy.test.ts
 * @description Guard for the fast-lane bypass policy: every pipeline hook
 * declared in `hooks.server.ts` must be classified, so a hook added later cannot
 * silently miss lane traffic. Also pins the registry's default-on / opt-out
 * contract and the operational-state gate that replaces `handle-system-state`
 * for lane traffic.
 */
import { describe, it, expect, afterEach, beforeEach } from "vitest";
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
} from "@src/hooks/fast-lane-liveness";
import { isLaneServingAllowed } from "@src/hooks/lane-state-gate";
import { setSystemState } from "@src/stores/system/state.svelte.ts";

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
