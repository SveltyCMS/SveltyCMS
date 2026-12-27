/**
 * @file tests/unit/rate-limit/adaptive.test.ts
 * @description Adaptive throttling, RBAC role-tier seeding, and tenant-plan caching contracts.
 *
 * Features:
 * - adaptive: original suite (kept verbatim)
 * - role-tiers: merged suite preserved verbatim under its stem describe
 * - tenant-plan: merged suite preserved verbatim under its stem describe
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { computeAdaptiveBucket, resolveUserTier } from "@utils/rate-limit/adaptive";
import type { BaseRateLimitConfig } from "@utils/rate-limit/adaptive";
import {
  seedRoleTier,
  _resetRoleTiers,
  resolveRoleTier,
  seedRoleTiers,
} from "@utils/rate-limit/role-tiers";
import {
  seedTenantPlan,
  _resetTenantPlans,
  getTenantPlanScale,
} from "@utils/rate-limit/tenant-plan";

const BASE: BaseRateLimitConfig = {
  capacity: 100,
  refillPerSecond: 100 / 60, // 100 Tokens pro 60s-Fenster
  maxRequests: 100,
  windowMs: 60_000,
};

describe("resolveUserTier", () => {
  afterEach(() => {
    _resetRoleTiers();
    _resetTenantPlans();
  });

  it("admin via role", () => expect(resolveUserTier({ role: "admin" })).toBe("admin"));
  it("admin via isAdmin-Flag", () => expect(resolveUserTier({ isAdmin: true })).toBe("admin"));
  it("RBAC-seeded editor → staff", () => {
    seedRoleTier("editor", { permissions: ["collection:write"] });
    expect(resolveUserTier({ role: "editor" })).toBe("staff");
  });
  it("unseeded named role with userId → guest", () =>
    expect(resolveUserTier({ role: "editor", userId: "u1" })).toBe("guest"));
  it("userId vorhanden → guest", () => expect(resolveUserTier({ userId: "u1" })).toBe("guest"));
  it("kein user/role → anonymous", () => expect(resolveUserTier({})).toBe("anonymous"));
});

describe("computeAdaptiveBucket", () => {
  afterEach(() => {
    _resetRoleTiers();
    _resetTenantPlans();
  });

  it("Admin bekommt mehr Kapazitaet als Gast", () => {
    const admin = computeAdaptiveBucket(BASE, { role: "admin", tenantId: "global" });
    const guest = computeAdaptiveBucket(BASE, { userId: "u1", tenantId: "global" });
    expect(admin.capacity).toBeGreaterThan(guest.capacity);
  });

  it("enterprise plan cache scales vs free/global", () => {
    seedTenantPlan("acme", "enterprise");
    const tenant = computeAdaptiveBucket(BASE, { userId: "u1", tenantId: "acme" });
    const global = computeAdaptiveBucket(BASE, { userId: "u1", tenantId: "global" });
    expect(tenant.capacity).toBeGreaterThan(global.capacity);
  });

  it("Kapazitaet ist nie kleiner als 1", () => {
    const anon = computeAdaptiveBucket(BASE, { tenantId: "global" });
    expect(anon.capacity).toBeGreaterThanOrEqual(1);
  });

  it("Refill skaliert proportional zur Kapazitaet (Zeit zum Vollauf konstant)", () => {
    const base = { ...BASE, capacity: 100, refillPerSecond: 10 };
    const admin = computeAdaptiveBucket(base, { role: "admin", tenantId: "global" });
    // capacity/refill sollte konstant = base.capacity/base.refill = 10 sein
    const ratioBase = base.capacity / base.refillPerSecond;
    const ratioAdmin = admin.capacity / admin.refillPerSecond;
    expect(ratioAdmin).toBeCloseTo(ratioBase, 0);
  });

  it("anonymous stays at 1× base capacity", () => {
    const anon = computeAdaptiveBucket(BASE, { tenantId: "global" });
    expect(anon.capacity).toBe(BASE.capacity);
  });

  it("authenticated guest is 2× base capacity", () => {
    const guest = computeAdaptiveBucket(BASE, { userId: "u1", tenantId: "global" });
    expect(guest.capacity).toBe(BASE.capacity * 2);
  });

  it("zero or NaN base capacity still yields a usable bucket", () => {
    const zero = computeAdaptiveBucket({ ...BASE, capacity: 0, refillPerSecond: 0 }, {});
    expect(zero.capacity).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(zero.refillPerSecond)).toBe(true);
    expect(zero.refillPerSecond).toBeGreaterThan(0);
  });

  it("role Admin mixed case still maps to admin", () => {
    expect(resolveUserTier({ role: "Admin" })).toBe("admin");
  });
});

describe("role-tiers", () => {
  afterEach(() => {
    _resetRoleTiers();
  });

  describe("seedRoleTier", () => {
    it("ignores empty, null and whitespace-only role names", () => {
      seedRoleTier("", { permissions: ["collection:write"] });
      seedRoleTier(null, { permissions: ["collection:write"] });
      seedRoleTier(undefined, { permissions: ["collection:write"] });
      seedRoleTier("   ", { permissions: ["collection:write"] });

      expect(resolveRoleTier("")).toBeNull();
      expect(resolveRoleTier(null)).toBeNull();
      expect(resolveRoleTier(undefined)).toBeNull();
      expect(resolveRoleTier("   ")).toBeNull();
    });

    it("registers admins by flag or role name", () => {
      seedRoleTier("superuser", { isAdmin: true });
      expect(resolveRoleTier("superuser")).toBe("admin");
      expect(resolveRoleTier("anything", true)).toBe("admin");
      expect(resolveRoleTier(null, true)).toBe("admin");

      seedRoleTier("Admin", {});
      expect(resolveRoleTier("ADMIN")).toBe("admin");
    });

    it.each([
      "collection:write",
      "content:create",
      "user:update",
      "media:delete",
      "system:manage",
      "collection:write:own",
    ])("classifies roles with write-like permission %s as staff", (permission) => {
      seedRoleTier("editor", { permissions: [permission] });

      expect(resolveRoleTier("editor")).toBe("staff");
      _resetRoleTiers();
    });

    it("keeps read-only roles out of staff and demotes a previously staff role", () => {
      seedRoleTier("editor", { permissions: ["collection:write"] });
      expect(resolveRoleTier("editor")).toBe("staff");

      seedRoleTier("editor", { permissions: ["collection:read"] });
      expect(resolveRoleTier("editor")).toBeNull();

      seedRoleTier("reader", {});
      expect(resolveRoleTier("reader")).toBeNull();

      seedRoleTier("reader", { permissions: [] });
      expect(resolveRoleTier("reader")).toBeNull();
    });

    it("promotes a staff role to admin and removes it from staff", () => {
      seedRoleTier("lead", { permissions: ["collection:write"] });
      expect(resolveRoleTier("lead")).toBe("staff");

      seedRoleTier("lead", { isAdmin: true });
      expect(resolveRoleTier("lead")).toBe("admin");

      _resetRoleTiers();
      seedRoleTier("lead", { permissions: ["collection:write"] });
      expect(resolveRoleTier("lead")).toBe("staff");
    });

    it("normalizes role names and lookups (trim + lowercase)", () => {
      seedRoleTier("  EdItOr  ", { permissions: ["collection:write"] });

      expect(resolveRoleTier("  EDITOR  ")).toBe("staff");
    });

    it("trims unicode whitespace when resolving a role", () => {
      expect(resolveRoleTier("\u00a0admin\u00a0")).toBe("admin");
      expect(resolveRoleTier("\u3000admin\u3000")).toBe("admin");
      expect(resolveRoleTier("\u2000editor\u2000")).toBeNull();
    });

    it("returns null for an unseeded role", () => {
      expect(resolveRoleTier("unknown-role")).toBeNull();
    });
  });

  describe("seedRoleTiers", () => {
    it("seeds a batch of roles and delegates each entry", () => {
      seedRoleTiers([
        { name: "boss", isAdmin: true },
        { name: "author", permissions: ["content:create"] },
        { name: "viewer", permissions: ["content:read"] },
        { name: null },
        { name: "  Author  ", permissions: ["content:update"] },
      ]);

      expect(resolveRoleTier("boss")).toBe("admin");
      expect(resolveRoleTier("author")).toBe("staff");
      expect(resolveRoleTier("viewer")).toBeNull();
    });
  });
});

describe("tenant-plan", () => {
  afterEach(() => {
    _resetTenantPlans();
    vi.restoreAllMocks();
  });

  describe("tenant plan scale cache", () => {
    it("maps enterprise, pro, free, unknown and null plans", () => {
      seedTenantPlan("ent", "enterprise");
      seedTenantPlan("pro", "pro");
      seedTenantPlan("free", "free");
      seedTenantPlan("custom", "custom");
      seedTenantPlan("none", null);

      expect(getTenantPlanScale("ent")).toBe(3);
      expect(getTenantPlanScale("pro")).toBe(1.5);
      expect(getTenantPlanScale("free")).toBe(1);
      expect(getTenantPlanScale("custom")).toBe(1);
      expect(getTenantPlanScale("none")).toBe(1);
    });

    it("ignores missing and global tenant ids", () => {
      seedTenantPlan(null, "enterprise");
      seedTenantPlan(undefined, "enterprise");
      seedTenantPlan("", "enterprise");
      seedTenantPlan("global", "enterprise");

      expect(getTenantPlanScale("global")).toBe(1);
      expect(getTenantPlanScale(null)).toBe(1);
      expect(getTenantPlanScale(undefined)).toBe(1);
      expect(getTenantPlanScale("")).toBe(1);
    });

    it("returns 1 for misses and stale entries and keeps the 60s TTL boundary", () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      seedTenantPlan("acme", "pro");

      expect(getTenantPlanScale("acme", 1_000_000)).toBe(1.5);
      expect(getTenantPlanScale("acme", 1_059_999)).toBe(1.5);
      expect(getTenantPlanScale("acme", 1_060_000)).toBe(1);
      expect(getTenantPlanScale("missing", 1_000_000)).toBe(1);
      expect(now).toHaveBeenCalled();
    });

    it("evicts the oldest entry when the cache reaches its bound", () => {
      for (let i = 0; i < 4_096; i++) seedTenantPlan(`t${i}`, "pro");
      expect(getTenantPlanScale("t0")).toBe(1.5);

      seedTenantPlan("t2048", "enterprise");
      expect(getTenantPlanScale("t0")).toBe(1.5);
      expect(getTenantPlanScale("t2048")).toBe(3);

      seedTenantPlan("t4096", "enterprise");
      expect(getTenantPlanScale("t0")).toBe(1);
      expect(getTenantPlanScale("t1")).toBe(1.5);
      expect(getTenantPlanScale("t4096")).toBe(3);
    });

    it("reset clears every seeded plan", () => {
      seedTenantPlan("acme", "enterprise");
      expect(getTenantPlanScale("acme")).toBe(3);
      _resetTenantPlans();
      expect(getTenantPlanScale("acme")).toBe(1);
    });
  });
});
