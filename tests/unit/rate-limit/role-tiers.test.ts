/**
 * @file tests/unit/rate-limit/role-tiers.test.ts
 * @description RBAC-driven rate-limit tier seeding and resolution.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  _resetRoleTiers,
  resolveRoleTier,
  seedRoleTier,
  seedRoleTiers,
} from "@utils/rate-limit/role-tiers";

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
