/**
 * @file tests/unit/security/publication-policy.test.ts
 * @description Publication visibility policy: draft isolation, role-aware draft grants, and tenant query clamping.
 *
 * Features:
 * - publication-policy: original suite (kept verbatim)
 * - publication-draft-read: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect } from "vitest";
import {
  actorCanReadDrafts,
  applyPublicationToQuery,
  publicationCacheSuffix,
  resolvePublicationFilter,
} from "../../../src/utils/security/publication-policy";
import type { ActorContext } from "../../../src/utils/security/publication-policy";
import { buildTenantQuery } from "@src/services/sdk/namespaces/collections/read-pipeline";
import type { DatabaseId } from "@src/databases/db-interface";
import type { Role } from "@src/databases/auth/types";

describe("publication-policy — draft isolation & privilege gating", () => {
  it("forces unprivileged anonymous users to published", () => {
    expect(resolvePublicationFilter({}, "all")).toBe("published");
    expect(resolvePublicationFilter({}, "draft")).toBe("published");
    expect(resolvePublicationFilter({}, "published")).toBe("published");
    expect(resolvePublicationFilter({}, undefined)).toBe("published");
  });

  it("forces authenticated non-admin / non-editor users to published", () => {
    const regularUser = { _id: "u1", role: "user", email: "user@example.com" };
    expect(resolvePublicationFilter({ user: regularUser }, "all")).toBe("published");
    expect(resolvePublicationFilter({ user: regularUser }, "draft")).toBe("published");
    expect(resolvePublicationFilter({ user: regularUser }, "published")).toBe("published");
    expect(resolvePublicationFilter({ user: regularUser }, undefined)).toBe("published");

    const viewerUser = { _id: "u2", role: "viewer", email: "viewer@example.com" };
    expect(resolvePublicationFilter({ user: viewerUser }, "all")).toBe("published");
    expect(resolvePublicationFilter({ user: viewerUser }, "draft")).toBe("published");
  });

  it("allows admins (server-owned flag) to choose any publication filter and defaults to all", () => {
    const adminFlagUser = { _id: "admin2", isAdmin: true };
    expect(resolvePublicationFilter({ user: adminFlagUser }, "all")).toBe("all");
    expect(resolvePublicationFilter({ user: adminFlagUser }, "draft")).toBe("draft");
    expect(resolvePublicationFilter({ user: adminFlagUser }, undefined)).toBe("all");
  });

  it("does not treat a client-writable role string as admin authority", () => {
    const roleOnly = { _id: "admin1", role: "admin" };
    expect(resolvePublicationFilter({ user: roleOnly }, "all")).toBe("published");
    expect(resolvePublicationFilter({ user: roleOnly }, "draft")).toBe("published");
    expect(resolvePublicationFilter({ user: roleOnly }, undefined)).toBe("published");
  });

  it("forces editor role without draft permissions to published", () => {
    const unprivilegedEditor = { _id: "editor1", role: "editor" };
    expect(resolvePublicationFilter({ user: unprivilegedEditor }, "all")).toBe("published");
    expect(resolvePublicationFilter({ user: unprivilegedEditor }, "draft")).toBe("published");
    expect(resolvePublicationFilter({ user: unprivilegedEditor }, "published")).toBe("published");
    expect(resolvePublicationFilter({ user: unprivilegedEditor }, undefined)).toBe("published");
  });

  it("allows users with draft read permissions to choose any publication filter", () => {
    const privilegedEditor = {
      _id: "editor2",
      role: "editor",
      permissions: ["content:read_drafts"],
    };
    expect(resolvePublicationFilter({ user: privilegedEditor }, "all")).toBe("all");
    expect(resolvePublicationFilter({ user: privilegedEditor }, "draft")).toBe("draft");
    expect(resolvePublicationFilter({ user: privilegedEditor }, "published")).toBe("published");
    expect(resolvePublicationFilter({ user: privilegedEditor }, undefined)).toBe("all");
  });

  it("allows system caller to choose any publication filter and defaults to all", () => {
    expect(resolvePublicationFilter({ system: true }, "all")).toBe("all");
    expect(resolvePublicationFilter({ system: true }, "draft")).toBe("draft");
    expect(resolvePublicationFilter({ system: true }, "published")).toBe("published");
    expect(resolvePublicationFilter({ system: true }, undefined)).toBe("all");
  });
});

describe("applyPublicationToQuery — adapter-level status binding", () => {
  it("binds status=publish for the published filter", () => {
    const query = applyPublicationToQuery({ _id: "1" }, "published");
    expect(query).toEqual({ _id: "1", status: "publish" });
  });

  it("binds draft/unpublish $in for the draft filter", () => {
    const query = applyPublicationToQuery({ _id: "1" }, "draft");
    expect(query).toEqual({ _id: "1", status: { $in: ["draft", "unpublish"] } });
  });

  it("leaves the query unchanged for all", () => {
    const query = applyPublicationToQuery({ _id: "1", tenantId: "t1" }, "all");
    expect(query).toEqual({ _id: "1", tenantId: "t1" });
  });
});

describe("publicationCacheSuffix — privileged keys stay unfragmented", () => {
  it("omits a suffix for the unconstrained all filter (matches pre-policy keys)", () => {
    expect(publicationCacheSuffix("all")).toBe("");
  });

  it("keeps published/draft distinct so an all-cached row cannot leak to clamped callers", () => {
    expect(publicationCacheSuffix("published")).toBe(":published");
    expect(publicationCacheSuffix("draft")).toBe(":draft");
  });
});

describe("actorCanReadDrafts — multi-role roleIds path", () => {
  it("grants draft access when a secondary roleId carries collections:read_drafts", () => {
    expect(
      actorCanReadDrafts({
        user: { _id: "u1", role: "author", roleIds: ["reviewer"], permissions: [] },
        roles: [
          { _id: "author", name: "Author", permissions: ["collections:read"] },
          { _id: "reviewer", name: "Reviewer", permissions: ["collections:read_drafts"] },
        ],
      }),
    ).toBe(true);
  });

  it("denies draft access when no assigned roleId grants drafts", () => {
    expect(
      actorCanReadDrafts({
        user: { _id: "u1", role: "author", roleIds: ["guest"], permissions: [] },
        roles: [
          { _id: "author", name: "Author", permissions: ["collections:read"] },
          { _id: "reviewer", name: "Reviewer", permissions: ["collections:read_drafts"] },
        ],
      }),
    ).toBe(false);
  });
});

describe("publication-draft-read", () => {
  const TENANT = "tenant-1" as DatabaseId;

  const roles = [
    {
      _id: "admin",
      name: "Administrator",
      isAdmin: true,
      permissions: [],
    },
    {
      _id: "editor",
      name: "Editor",
      isAdmin: false,
      permissions: [
        "collections:read",
        "collections:read_drafts",
        "content:read_drafts",
        "collections:update",
      ],
    },
    {
      _id: "author",
      name: "Author",
      isAdmin: false,
      permissions: ["collections:read", "collections:create", "collections:update"],
    },
  ] as unknown as Role[];

  const editorUser = { _id: "u-editor", role: "editor", permissions: [] as string[] };
  const authorUser = { _id: "u-author", role: "author", permissions: [] as string[] };
  const adminUser = { _id: "u-admin", role: "admin", isAdmin: true, permissions: [] as string[] };

  describe("publication policy — draft reads (P4)", () => {
    it("editor role grants draft visibility even though user.permissions is empty", () => {
      const actor: ActorContext = { user: editorUser, roles };
      expect(actorCanReadDrafts(actor)).toBe(true);
      expect(resolvePublicationFilter(actor, null)).toBe("all");
    });

    it("editor can explicitly request drafts", () => {
      expect(resolvePublicationFilter({ user: editorUser, roles }, "draft")).toBe("draft");
    });

    it("author role (no draft grant) stays clamped to published", () => {
      const actor: ActorContext = { user: authorUser, roles };
      expect(actorCanReadDrafts(actor)).toBe(false);
      expect(resolvePublicationFilter(actor, null)).toBe("published");
      // An explicit escalation request is clamped too — the installed admin role
      // being present in the set must not elevate somebody else.
      expect(resolvePublicationFilter(actor, "all")).toBe("published");
    });

    it("guest sees published only", () => {
      expect(resolvePublicationFilter(null, null)).toBe("published");
      expect(resolvePublicationFilter({ user: null, roles }, "all")).toBe("published");
    });

    it("admin and system actors keep unrestricted access", () => {
      expect(resolvePublicationFilter({ user: adminUser, roles }, null)).toBe("all");
      expect(resolvePublicationFilter({ system: true }, null)).toBe("all");
    });

    it("a direct draft grant on the user row still works (API keys / legacy users)", () => {
      expect(
        resolvePublicationFilter(
          { user: { _id: "svc", role: "guest", permissions: ["collections:read_drafts"] } },
          null,
        ),
      ).toBe("all");
    });

    it("editor query does not exclude drafts; guest query does (tenant-scoped)", () => {
      const filter = { title: { $contains: "launch" } };

      const editorQuery = buildTenantQuery(filter, TENANT, { user: editorUser, roles }, null);
      expect(editorQuery.effectiveFilter).toBe("all");
      expect(editorQuery.query.status).toBeUndefined();
      expect(editorQuery.query.tenantId).toBe("tenant-1");

      const guestQuery = buildTenantQuery(filter, TENANT, { user: null }, null);
      expect(guestQuery.effectiveFilter).toBe("published");
      expect(guestQuery.query.status).toBe("publish");
      expect(guestQuery.query.tenantId).toBe("tenant-1");
    });
  });
});
