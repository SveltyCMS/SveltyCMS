/**
 * @file tests/unit/auth/rbac-can.test.ts
 * @description RBAC model contract: 256-bit mask + string ids as source of truth,
 * derived `workflow:<wf>:<transition>` permissions, and the single `can()`
 * decision function with any / own / section scope.
 *
 * Features:
 * - Mask widening: bits 45, 100 and 255 are representable; a mask persisted by
 *   the 64-bit engine still resolves (admin super-mask and ordinary masks)
 * - Derived workflow ids can be granted without a catalog entry, and deny by default
 * - `can()` own scope denies another actor's row and allows the owner's
 * - Scoped grants never widen to `any`; revocation epochs deny a live session
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  ADMIN_PERM_MASK,
  LEGACY_ADMIN_PERM_MASK,
  MAX_PERMISSION_BIT_INDEX,
  PERMISSION_MASK_BITS,
  getPermissionBit,
  getStaticPermissionBit,
  hasPermissionBitmask,
  isDerivedWorkflowPermissionId,
  normalizePermMask,
  permissionBit,
  toPersistablePermMask,
} from "@src/databases/auth/permission-bitmask";
import { actorFromLocals, can, holdsScopedGrant, resolveGrants } from "@src/databases/auth/can";
import {
  resetRevocationEpochs,
  revokeAllSessions,
  revokeUserSessions,
} from "@src/databases/auth/revocation-epoch";
import type { Role, User } from "@src/databases/auth/types";

const role = (id: string, permissions: string[], isAdmin = false): Role =>
  ({ _id: id, name: id.charAt(0).toUpperCase() + id.slice(1), isAdmin, permissions }) as Role;

const user = (id: string, roleId: string, permissions: string[] = []): User =>
  ({ _id: id, email: `${id}@example.test`, role: roleId, permissions }) as unknown as User;

/** Actor holding the given grants as strings, with no session mask. */
const actorWith = (permissions: string[], roles: Role[] = [], userId = "user-1") => ({
  user: user(userId, roles[0]?._id ?? "editor", permissions),
  roles,
});

describe("permission mask widening (256-bit)", () => {
  it("exposes a 256-bit admin mask and a 256-bit addressable window", () => {
    expect(PERMISSION_MASK_BITS).toBe(256);
    expect(MAX_PERMISSION_BIT_INDEX).toBe(255);
    expect(ADMIN_PERM_MASK).toBe((1n << 256n) - 1n);
  });

  it("represents bits 45, 100 and 255", () => {
    for (const index of [45, 100, 255]) {
      const bit = permissionBit(index);
      expect(bit).toBe(1n << BigInt(index));
      expect(hasPermissionBitmask(bit, bit)).toBe(true);
      // A mask holding that single bit grants nothing else in the window.
      expect(hasPermissionBitmask(bit, permissionBit(index === 255 ? 254 : 255))).toBe(false);
    }
    // The legacy presence bit stays reserved: no bit is allocated for index 256+.
    expect(permissionBit(256)).toBe(0n);
    expect(permissionBit(-1)).toBe(0n);
  });

  it("still resolves a mask persisted by the 64-bit engine", () => {
    // A 64-bit admin session: every catalog bit set, bit 63 present.
    expect(normalizePermMask(LEGACY_ADMIN_PERM_MASK)).toBe(ADMIN_PERM_MASK);
    expect(hasPermissionBitmask(LEGACY_ADMIN_PERM_MASK, "collection:write")).toBe(true);
    expect(hasPermissionBitmask(LEGACY_ADMIN_PERM_MASK, "system:admin")).toBe(true);

    // An ordinary 64-bit mask: collections:read + collection:write only.
    const legacyEditorMask =
      getStaticPermissionBit("collections:read") | getStaticPermissionBit("collection:write");
    expect(legacyEditorMask < 1n << 64n).toBe(true);
    expect(hasPermissionBitmask(legacyEditorMask, "collection:write")).toBe(true);
    expect(hasPermissionBitmask(legacyEditorMask, "media:delete")).toBe(false);
    // Persisting keeps the admin super-mask intact in either layout.
    expect(toPersistablePermMask(LEGACY_ADMIN_PERM_MASK)).toBe(ADMIN_PERM_MASK);
  });

  it("allocates dynamic bits inside the widened window, never bit 63", () => {
    const a = getPermissionBit("plugin:test:alpha");
    const b = getPermissionBit("plugin:test:beta");
    expect(a).toBeGreaterThan(0n);
    expect(b).toBeGreaterThan(0n);
    expect(a).not.toBe(b);
    expect(a).toBe(getPermissionBit("plugin:test:alpha"));
    // The allocator walks past the legacy 64-bit window instead of stopping at
    // bit 62, and never hands out the reserved presence bit (63).
    const allocated: bigint[] = [];
    for (let i = 0; i < 40; i++) allocated.push(getPermissionBit(`plugin:test:widening-${i}`));
    expect(allocated.every((bit) => bit > 0n)).toBe(true);
    expect(Math.max(...allocated.map((bit) => bit.toString(2).length))).toBeGreaterThan(64);
    expect([...allocated, a, b]).not.toContain(1n << 63n);
  });
});

describe("derived workflow permissions", () => {
  it("recognises the derived id grammar and never bit-indexes it", () => {
    expect(isDerivedWorkflowPermissionId("workflow:blog-review:approve")).toBe(true);
    expect(isDerivedWorkflowPermissionId("workflow:transition")).toBe(false);
    expect(getPermissionBit("workflow:blog-review:approve")).toBe(0n);
  });

  it("grants one derived transition when that id is held", () => {
    const actor = actorWith(["workflow:blog-review:approve"]);
    expect(can(actor, "workflow:blog-review:approve")).toBe(true);
    // Same workflow, different transition → denied.
    expect(can(actor, "workflow:blog-review:publish")).toBe(false);
    // Different workflow, same transition name → denied.
    expect(can(actor, "workflow:news-review:approve")).toBe(false);
  });

  it("denies a derived transition nobody was granted", () => {
    const actor = actorWith(["collection:write"]);
    expect(can(actor, "workflow:blog-review:approve")).toBe(false);
    // The base capability is NOT a wildcard over the per-workflow ids: holding
    // `workflow:transition` may not answer `workflow:<wf>:<transition>`.
    expect(can(actorWith(["workflow:transition"]), "workflow:blog-review:approve")).toBe(false);
    // …neither does it answer the plain derived id's wildcard-less siblings.
    expect(can(actorWith(["workflow:transition"]), "workflow:transition")).toBe(true);
    // Per-workflow wildcard.
    expect(can(actorWith(["workflow:blog-review:*"]), "workflow:blog-review:publish")).toBe(true);
    expect(can(actorWith(["workflow:blog-review:*"]), "workflow:news-review:publish")).toBe(false);
    // Only the EXACT id or that workflow's wildcard grants the derived id.
    expect(can(actorWith(["workflow:blog-review:publish"]), "workflow:blog-review:publish")).toBe(
      true,
    );
    expect(can(actorWith(["workflow:blog-review:*"]), "workflow:blog-review:approve")).toBe(true);
  });
});

describe("can(): scope any | own | section:<id>", () => {
  it("denies someone else's row and allows the owner's row", () => {
    // An editor limited to their own rows.
    const ownActor = actorWith(["collection:write!own"], [], "user-1");
    expect(can(ownActor, "collection:write", { scope: "own", ownerId: "user-1" })).toBe(true);
    expect(can(ownActor, "collection:write", { scope: "own", ownerId: "user-2" })).toBe(false);
    // No owner information → fail closed.
    expect(can(ownActor, "collection:write", { scope: "own" })).toBe(false);
    // An own-scoped grant never answers the tenant-wide question.
    expect(can(ownActor, "collection:write")).toBe(false);

    // An unscoped grant answers both.
    const anyActor = actorWith(["collection:write"], [], "user-1");
    expect(can(anyActor, "collection:write")).toBe(true);
    expect(can(anyActor, "collection:write", { scope: "own", ownerId: "user-1" })).toBe(true);
    expect(can(anyActor, "collection:write", { scope: "own", ownerId: "user-2" })).toBe(true);
  });

  it("keeps section grants inside their section", () => {
    const sectionActor = actorWith(["collection:write!section:blog"]);
    expect(can(sectionActor, "collection:write", { scope: "section:blog" })).toBe(true);
    expect(can(sectionActor, "collection:write", { scope: "section:news" })).toBe(false);
    expect(can(sectionActor, "collection:write", { sectionId: "news" })).toBe(false);
    expect(
      can(actorWith(["collection:write!section:*"]), "collection:write", { scope: "section:news" }),
    ).toBe(true);
  });

  it("never answers an `own` request from a section grant", () => {
    // "rows in blog" is a row-set grant, not an ownership grant: a section editor
    // must not pass an ownership check on someone else's row just because that
    // row happens to live in the section.
    const blog = actorWith(["collection:write!section:blog"], [], "user-1");
    expect(can(blog, "collection:write", { scope: "own", ownerId: "user-2" })).toBe(false);
    expect(can(blog, "collection:write", { scope: "own", ownerId: "user-1" })).toBe(false);
    expect(
      can(blog, "collection:write", { scope: "own", ownerId: "user-1", sectionId: "blog" }),
    ).toBe(false);
    const everySection = actorWith(["collection:write!section:*"], [], "user-1");
    expect(can(everySection, "collection:write", { scope: "own", ownerId: "user-1" })).toBe(false);
    // An explicit own-scoped grant still answers it (the two scopes do not mix).
    expect(
      can(actorWith(["collection:write!own"], [], "user-1"), "collection:write", {
        scope: "own",
        ownerId: "user-1",
      }),
    ).toBe(true);
  });

  it("reports whether an ownership lookup can help (holdsScopedGrant)", () => {
    expect(holdsScopedGrant(actorWith(["collection:write!own"]), "collection:write", "own")).toBe(
      true,
    );
    expect(holdsScopedGrant(actorWith(["collection:write"]), "collection:write", "own")).toBe(true);
    expect(holdsScopedGrant(actorWith(["collection:read"]), "collection:write", "own")).toBe(false);
    // A mask-only session with no own-scoped grant does not justify a row read.
    expect(
      holdsScopedGrant(
        {
          user: user("user-1", "editor"),
          permMask: getStaticPermissionBit("collection:write"),
          permRev: 1,
        },
        "collection:write",
        "own",
      ),
    ).toBe(false);
  });

  it("decides from the session mask when it is epoch-fresh", () => {
    const masked = {
      user: user("user-1", "editor"),
      permMask: getStaticPermissionBit("collection:write"),
      permRev: 0,
    };
    expect(can(masked, "collection:write")).toBe(true);
    expect(can(masked, "media:delete")).toBe(false);
    // An `own` scope is never satisfiable from the mask alone.
    expect(can(masked, "collection:write", { scope: "own", ownerId: "user-1" })).toBe(false);
    // A stale mask falls back to the string grants, which are the source of truth.
    const stale = { ...masked, permRev: -1 };
    expect(can(stale, "collection:write")).toBe(false);
  });

  it("denies a revoked session even when it holds the grant", () => {
    const issuedAt = Date.now() - 60_000;
    const actor = { ...actorWith(["collection:write"], [], "user-1"), sessionIssuedAt: issuedAt };
    expect(can(actor, "collection:write")).toBe(true);
    revokeUserSessions("user-1");
    expect(can(actor, "collection:write")).toBe(false);
    revokeAllSessions();
    expect(
      can({ ...actorWith(["collection:write"]), sessionIssuedAt: issuedAt }, "collection:write"),
    ).toBe(false);
  });

  it("denies cross-tenant subjects before any grant is read", () => {
    const actor = { ...actorWith(["collection:write"]), tenantId: "tenant-a" };
    expect(can(actor, "collection:write", { tenantId: "tenant-a" })).toBe(true);
    expect(can(actor, "collection:write", { tenantId: "tenant-b" })).toBe(false);
  });

  it("grants everything to an admin and nothing to an anonymous caller", () => {
    expect(can({ user: user("admin-1", "admin"), isAdmin: true }, "anything:at:all")).toBe(true);
    expect(can({ user: null }, "collection:write")).toBe(false);
    expect(can(undefined, "collection:write")).toBe(false);
  });

  it("resolves role grants (aliases included) and builds actors from locals", () => {
    const editorRole = role("editor", ["collections:create", "workflow:transition"]);
    const actor = actorFromLocals({
      user: user("user-9", "editor"),
      roles: [editorRole],
      permMask: undefined,
      isAdmin: false,
      tenantId: "tenant-a",
    });
    // `collections:create` is a catalog alias of `collections:write`.
    expect(can(actor, "collections:write")).toBe(true);
    expect(can(actor, "collections:write", { scope: "own", ownerId: "user-9" })).toBe(true);
    expect(can(actor, "collection:delete")).toBe(false);
    expect(resolveGrants(actor)?.map((g) => g.id)).toContain("collections:write");
  });

  beforeEach(() => {
    resetRevocationEpochs();
  });
});
