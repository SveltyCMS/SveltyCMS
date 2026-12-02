/**
 * @file tests/unit/security/publication-draft-read.test.ts
 * @description P4 — editors (and reviewers) must read drafts; guests must not.
 *
 * The draft grant lives on the *role row* (`collections:read_drafts`), not on
 * the user row. The old policy only inspected `user.permissions`, so an editor
 * resolved to the same "published" clamp as an anonymous visitor. These tests
 * pin the role-aware resolution and the query it produces.
 */

import { describe, expect, it } from "vitest";
import {
  actorCanReadDrafts,
  resolvePublicationFilter,
  type ActorContext,
} from "@utils/security/publication-policy";
import { buildTenantQuery } from "@src/services/sdk/namespaces/collections/read-pipeline";
import type { DatabaseId } from "@src/databases/db-interface";
import type { Role } from "@src/databases/auth/types";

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
