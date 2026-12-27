/**
 * @file tests/unit/security/safe-query-tenant-isolation.test.ts
 * @description Safe-query tenant isolation, branded system scopes, and the tenant isolation matrix.
 *
 * Features:
 * - safe-query-manual: merged suite preserved verbatim under its stem describe
 * - tenant-isolation-matrix: merged suite preserved verbatim under its stem describe
 * - system-tenant-scope: merged suite preserved verbatim under its stem describe
 */

import {
  withSystemScope,
  createSystemTenantScope,
  hasTenantBypass,
  isSystemTenantScope,
} from "@src/databases/system-tenant-scope";
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  assertTenantContext,
  isMultiTenantMode,
  resetSafeQueryCache,
  safeQuery,
} from "../../../src/utils/security/safe-query";
import { applyTenantFilterToMongoQuery } from "@src/databases/core/relational-utils";

vi.mock("@src/databases/config-state", () => ({
  getPrivateEnv: () => (globalThis as any).__privateEnv,
  setPrivateEnv: (env: any) => {
    (globalThis as any).__privateEnv = env;
  },
  loadPrivateConfig: () => Promise.resolve((globalThis as any).__privateEnv),
  clearPrivateConfigCache: () => {},
}));

describe("safe-query-manual", () => {
  describe("safeQuery Hardening", () => {
    beforeEach(() => {
      // Reset global privateEnv before each test
      (globalThis as any).__privateEnv = null;
      resetSafeQueryCache();
    });

    it("returns the caller's object unchanged (same reference, no clone) on the bypass path", () => {
      // Reference identity is the allocation proof: a defensive copy would fail this.
      const query = { name: "test", count: 2 };
      expect(safeQuery(query, "tenant-1", { bypassSafeQuery: true })).toBe(query);
    });

    it("should allow scoped tenantId in multi-tenant mode", () => {
      // Set multi-tenant mode in the mocked config
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      const query = { name: "test" };
      const result = safeQuery(query, "tenant-1");
      expect((result as any).tenantId).toBe("tenant-1");
      expect(result.name).toBe("test");
    });

    it("should treat an explicit null tenantId as the global scope in multi-tenant mode", () => {
      // Set multi-tenant mode in the mocked config
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      const query = { name: "test" };
      // `tenantId: null` is the *documented* explicit global scope — rows with
      // `tenantId IS NULL` (multi-tenancy.mdx → "Explicit Global Scope"), not a
      // missing context. Rejecting it broke every global-tenant read once
      // MULTI_TENANT was active (the global admin, public pages, wizard content).
      const result = safeQuery(query, null);
      expect((result as any).tenantId).toBeNull();
      expect(result.name).toBe("test");
    });

    it("should not overwrite a narrower explicit query filter with the global scope", () => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      const result = safeQuery({ name: "test", tenantId: "tenant-1" }, null);
      expect((result as any).tenantId).toBe("tenant-1");
    });

    it("should throw error on undefined tenantId in multi-tenant mode", () => {
      // Set multi-tenant mode in the mocked config
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      const query = { name: "test" };
      expect(() => safeQuery(query, undefined)).toThrow("Security Violation");
    });

    it("should allow undefined tenantId in single-tenant mode", () => {
      // Set single-tenant mode in the mocked config
      (globalThis as any).__privateEnv = { MULTI_TENANT: false };
      const query = { name: "test" };
      const result = safeQuery(query, undefined);
      expect((result as any).tenantId).toBeUndefined();
      expect(result.name).toBe("test");
    });

    it("should allow null tenantId in single-tenant mode", () => {
      // Set single-tenant mode in the mocked config
      (globalThis as any).__privateEnv = { MULTI_TENANT: false };
      const query = { name: "test" };
      const result = safeQuery(query, null);
      expect(result.name).toBe("test");
    });

    it("should bypass tenant check with branded systemScope in multi-tenant mode", async () => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      const { withSystemScope } = await import("@src/databases/system-tenant-scope");
      const query = { name: "test" };
      const result = safeQuery(query, undefined, withSystemScope("testing") as any);
      expect(result.name).toBe("test");
    });

    it("should honor branded systemScope in multi-tenant mode", () => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      const result = safeQuery({ name: "test" }, undefined, withSystemScope("bootstrap"));
      expect(result.name).toBe("test");
    });

    it("should exclude soft-deleted and legacy rows by default", () => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: false };
      const result = safeQuery({ name: "test" }, undefined);
      expect((result as any).isDeleted).toEqual({ $ne: true });
    });

    it("should omit soft-delete filter when includeDeleted is true", () => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: false };
      const result = safeQuery({ name: "test" }, undefined, {
        includeDeleted: true,
      });
      expect((result as any).isDeleted).toBeUndefined();
    });

    it("assertTenantContext fails closed under MULTI_TENANT without tenantId", () => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      resetSafeQueryCache();
      expect(isMultiTenantMode()).toBe(true);
      expect(() => assertTenantContext({})).toThrow("Security Violation");
      expect(() => assertTenantContext({ tenantId: "t1" })).not.toThrow();
      // Explicit global scope (IS NULL rows) is a scope decision, not a missing one.
      expect(() => assertTenantContext({ tenantId: null })).not.toThrow();
      expect(() => assertTenantContext(withSystemScope("bootstrap"))).not.toThrow();
      // Forged systemScope must not pass
      expect(() =>
        assertTenantContext({ systemScope: { kind: "system", reason: "scheduler" } } as any),
      ).toThrow("Security Violation");
    });

    it("assertTenantContext is a no-op in single-tenant mode", () => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: false };
      resetSafeQueryCache();
      expect(isMultiTenantMode()).toBe(false);
      expect(() => assertTenantContext(undefined)).not.toThrow();
    });

    it('treats the legacy "global" sentinel as no tenant predicate (SQL parity)', () => {
      // SQL's getEffectiveTenantId maps "global" → undefined (no tenant filter);
      // the same sentinel must not stamp a literal `tenantId: "global"` filter on
      // Mongo — rows in the global layer carry tenantId null/missing, so the
      // literal filter matched nothing (GDPR lookups failed on Mongo only).
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      resetSafeQueryCache();

      const scoped = safeQuery({ _id: "user-1" }, "global") as Record<string, unknown>;
      expect(scoped.tenantId).toBeUndefined();
      expect(scoped._id).toBe("user-1");
      expect(scoped.isDeleted).toEqual({ $ne: true });

      // Still a valid scope decision for the fail-closed gate (never throws)
      expect(() => safeQuery({ _id: "user-1" }, "global")).not.toThrow();
      // The missing-scope contract is unaffected
      expect(() => safeQuery({ _id: "user-1" }, undefined)).toThrow(/Security Violation/);

      // A narrower explicit query filter is never widened
      const narrow = safeQuery({ _id: "x", tenantId: "tenant-a" }, "global") as Record<
        string,
        unknown
      >;
      expect(narrow.tenantId).toBe("tenant-a");
    });
  });
});

describe("tenant-isolation-matrix", () => {
  describe("tenant isolation matrix (MULTI_TENANT on)", () => {
    beforeEach(() => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      resetSafeQueryCache();
    });

    // ── Shared fail-closed ──────────────────────────────────────────────────

    describe("assertTenantContext / safeQuery", () => {
      it("throws when MT on and tenantId missing (media/auth/content entry)", () => {
        expect(() => assertTenantContext({}, "media.files.upload")).toThrow(/Security Violation/);
        expect(() => assertTenantContext(undefined, "auth.getUserById")).toThrow(
          /Security Violation/,
        );
        expect(() => assertTenantContext({}, "content.nodes.getStructure")).toThrow(
          /Security Violation/,
        );
        expect(() => safeQuery({ _id: "x" }, undefined)).toThrow(/Security Violation/);
      });

      it("allows branded systemScope through safeQuery for system ops", async () => {
        const { withSystemScope } = await import("@src/databases/system-tenant-scope");
        expect(() =>
          safeQuery({ _id: "x" }, undefined, withSystemScope("scheduler") as any),
        ).not.toThrow();
      });

      it("treats DEMO as tenant-isolated even when MULTI_TENANT is false", () => {
        (globalThis as any).__privateEnv = { MULTI_TENANT: false, DEMO: true };
        resetSafeQueryCache();

        expect(() => assertTenantContext({}, "content.nodes.getStructure")).toThrow(
          /Security Violation/,
        );
      });

      it("rejects forged systemScope objects without brand in safeQuery", () => {
        expect(() =>
          safeQuery({ _id: "x" }, undefined, {
            systemScope: { kind: "system", reason: "scheduler" },
          } as any),
        ).toThrow(/Security Violation/);
      });

      it("rejects forgeable bypassTenantCheck boolean", () => {
        expect(() => assertTenantContext({ bypassTenantCheck: true } as any, "system")).toThrow(
          /Security Violation/,
        );
      });
    });

    // ── Media: upload / get / delete ────────────────────────────────────────

    describe("media files (options-last semantics)", () => {
      it("tenant A filter cannot match tenant B document (Mongo-shaped)", () => {
        const forA = safeQuery({ _id: "file-1" }, "tenant-A");
        expect((forA as any).tenantId).toBe("tenant-A");
        // Document owned by B would not match filter for A
        const docB = { _id: "file-1", tenantId: "tenant-B" };
        expect(docB.tenantId).not.toBe((forA as any).tenantId);
      });

      it("tenant A applyTenantFilterToMongoQuery scopes query", () => {
        const q = applyTenantFilterToMongoQuery({ _id: "m1" }, { tenantId: "tenant-A" as any });
        expect(q).toEqual({ _id: "m1", tenantId: "tenant-A" });
      });

      it("includeLegacyUntenanted is opt-in only (default no null-tenant OR)", () => {
        const scoped = safeQuery({ folderId: null }, "tenant-A");
        expect((scoped as any).tenantId).toBe("tenant-A");
        // Legacy expansion is NOT applied by safeQuery itself — media layer only when flag set
        expect((scoped as any).tenantId).not.toEqual({ $in: ["tenant-A", null, undefined] });
      });
    });

    // ── Auth: getUserById / getUserByEmail ──────────────────────────────────

    describe("auth getUserById / getUserByEmail", () => {
      it("tenant A cannot read tenant B user via safeQuery filter", () => {
        const filterA = safeQuery({ _id: "user-1" }, "tenant-A");
        const userB = { _id: "user-1", email: "b@ex.com", tenantId: "tenant-B" };
        expect((filterA as any).tenantId).toBe("tenant-A");
        expect(userB.tenantId).not.toBe((filterA as any).tenantId);
      });

      it("getUserByEmail criteria.tenantId scopes filter", () => {
        const filter = safeQuery({ email: "a@ex.com" }, "tenant-A");
        expect((filter as any).tenantId).toBe("tenant-A");
        expect((filter as any).email).toBe("a@ex.com");
      });
    });

    // ── Content: getStructure ───────────────────────────────────────────────

    describe("content nodes getStructure", () => {
      it("tenant A structure filter excludes tenant B", () => {
        const conditions: any[] = [];
        const tenantCol = { name: "tenantId" }; // symbolic
        // applyTenantFilter with mock eq via real util uses drizzle eq — use object path
        const scoped = applyTenantFilterToMongoQuery({}, { tenantId: "tenant-A" as any });
        expect(scoped).toEqual({ tenantId: "tenant-A" });
        const nodeB = { path: "/posts", tenantId: "tenant-B" };
        expect(nodeB.tenantId).not.toBe((scoped as any).tenantId);
        void conditions;
        void tenantCol;
      });
    });

    // ── Cross-tenant matrix table ───────────────────────────────────────────

    describe("matrix: method × MT on × missing tenant", () => {
      const ops = [
        "media.files.upload",
        "media.files.getByHash",
        "media.files.delete",
        "auth.getUserById",
        "auth.getUserByEmail",
        "content.nodes.getStructure",
        "content.nodes.create",
        "content.nodes.update",
        "content.nodes.delete",
        "system.websiteTokens.getByTokenHash",
        "system.virtualFolder.getAll",
        "system.themes.getDefaultTheme",
      ];
      for (const op of ops) {
        it(`${op} fails closed without tenantId`, () => {
          expect(() => assertTenantContext({}, op)).toThrow(/Security Violation/);
        });
      }

      it("system.jobs.getNextReady allows branded withSystemScope (scheduler)", async () => {
        const { withSystemScope } = await import("@src/databases/system-tenant-scope");
        expect(() =>
          assertTenantContext(withSystemScope("scheduler") as any, "system.jobs.getNextReady"),
        ).not.toThrow();
      });

      it("content.nodes.bulkUpdate/deleteMany fail-closed without tenant under MT", () => {
        expect(() => assertTenantContext({}, "content.nodes.bulkUpdate")).toThrow(
          /Security Violation|tenant/i,
        );
        expect(() => assertTenantContext({}, "content.nodes.deleteMany")).toThrow(
          /Security Violation|tenant/i,
        );
        expect(() =>
          assertTenantContext({ tenantId: "t-a" as any }, "content.nodes.bulkUpdate"),
        ).not.toThrow();
      });
    });
  });

  describe("tenant isolation matrix (MULTI_TENANT off)", () => {
    beforeEach(() => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: false };
      resetSafeQueryCache();
    });

    it("allows missing tenantId (single-tenant / benchmark)", () => {
      expect(() => assertTenantContext(undefined, "media.files.upload")).not.toThrow();
      expect(() => safeQuery({ _id: "x" }, undefined)).not.toThrow();
    });
  });
});

describe("system-tenant-scope", () => {
  describe("SystemTenantScope brand", () => {
    beforeEach(() => {
      (globalThis as any).__privateEnv = { MULTI_TENANT: true };
      resetSafeQueryCache();
    });

    it("createSystemTenantScope produces isSystemTenantScope-true values", () => {
      const scope = createSystemTenantScope("scheduler");
      expect(scope.kind).toBe("system");
      expect(scope.reason).toBe("scheduler");
      expect(isSystemTenantScope(scope)).toBe(true);
    });

    it("rejects plain objects that look like system scopes", () => {
      expect(isSystemTenantScope({ kind: "system", reason: "scheduler" })).toBe(false);
      expect(isSystemTenantScope({ kind: "system", reason: "scheduler", brand: true })).toBe(false);
      expect(isSystemTenantScope(null)).toBe(false);
      expect(isSystemTenantScope(undefined)).toBe(false);
    });

    it("withSystemScope attaches a valid brand", () => {
      const opts = withSystemScope("testing", { limit: 5 });
      expect(opts.limit).toBe(5);
      expect(isSystemTenantScope(opts.systemScope)).toBe(true);
      expect(hasTenantBypass(opts)).toBe(true);
    });

    it("hasTenantBypass accepts branded systemScope only", () => {
      expect(hasTenantBypass(withSystemScope("bootstrap"))).toBe(true);
      expect(hasTenantBypass({ bypassTenantCheck: true } as any)).toBe(false);
      expect(hasTenantBypass({ bypassSafeQuery: true })).toBe(true);
      expect(hasTenantBypass({})).toBe(false);
      expect(hasTenantBypass({ systemScope: { kind: "system", reason: "x" } as any })).toBe(false);
    });

    it("assertTenantContext accepts branded scope under MT", () => {
      expect(() => assertTenantContext(withSystemScope("scheduler") as any, "jobs")).not.toThrow();
    });

    it("assertTenantContext rejects forged scope under MT", () => {
      expect(() =>
        assertTenantContext(
          { systemScope: { kind: "system", reason: "scheduler" } } as any,
          "jobs",
        ),
      ).toThrow(/Security Violation/);
    });

    it("validates scopes across duplicated module instances", async () => {
      const first = await import("@src/databases/system-tenant-scope");
      const scope = first.createSystemTenantScope("scheduler");

      // The registry is parked on globalThis precisely so every copy of this
      // module shares it — that is the cross-copy property under test. Asserting
      // it directly keeps this pin meaningful under both runners: vitest (unit
      // suite) can re-evaluate the module, the tenant gate's `bun test` cannot.
      const registry = (globalThis as { __SVELTY_SYSTEM_SCOPE_REGISTRY__?: WeakSet<object> })
        .__SVELTY_SYSTEM_SCOPE_REGISTRY__;
      expect(registry).toBeInstanceOf(WeakSet);
      expect(registry?.has(scope)).toBe(true);

      const vitest = vi as unknown as { resetModules?: () => void };
      if (typeof vitest.resetModules !== "function") return;
      vitest.resetModules();

      // Simulate a second copy of this module: Vite's dev SSR runner can load it
      // alongside the statically imported one, and production chunking can
      // duplicate it. Copy B must recognise a scope minted by copy A — a
      // module-local Symbol brand failed here and silently rejected system work.
      const second = await import("@src/databases/system-tenant-scope");
      expect(second.isSystemTenantScope(scope)).toBe(true);
      expect(second.hasTenantBypass({ systemScope: scope })).toBe(true);
      // Forged objects still never pass, in either copy.
      expect(second.isSystemTenantScope({ kind: "system", reason: "scheduler" })).toBe(false);
    });
  });
});
