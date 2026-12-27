/**
 * @file tests/unit/security/access-rules.test.ts
 * @description Row-level access rules, write-operation constraints, and plugin sandbox/temporal-read validation.
 *
 * Features:
 * - access-rules: original suite (kept verbatim)
 * - bucket3-sandbox-access-temporal: merged suite preserved verbatim under its stem describe
 */

import { describe, expect, it, vi } from "vitest";
import {
  buildReadConstraint,
  mergeAccessConstraint,
  rowMatchesConstraint,
  assertCreateAccessAllowed,
  buildOperationConstraint,
} from "@src/services/security/access-rule-service";
import type { AccessRuleConfig } from "@src/services/security/access-rule-service";
import {
  assertPluginFsAllowed,
  assertPluginNetworkAllowed,
  createScopedDbAdapter,
  readSandboxedEnv,
  validatePluginManifest,
} from "@src/plugins/sandbox";
import { executeFindByIdAsOf } from "@src/services/sdk/namespaces/collections/revisions";
import type { IDBAdapter } from "@src/databases/db-interface";
import type { Schema } from "@src/content/types";

const CONFIG = {
  posts: {
    editor: { read: { authorId: "$user._id" } },
    reviewer: { read: { status: ["draft", "review"] } },
    regional: { read: { tenantId: "$tenant.id", status: "published" } },
    empty: { read: {} },
  },
} as never;

const editor = { _id: "user-1", role: "editor" };

describe("buildReadConstraint", () => {
  it("resolves $user._id", () => {
    expect(buildReadConstraint(CONFIG, "posts", { user: editor })).toEqual({
      authorId: "user-1",
    });
  });

  it("turns an array into $in", () => {
    expect(buildReadConstraint(CONFIG, "posts", { user: { _id: "u2", role: "reviewer" } })).toEqual(
      { status: { $in: ["draft", "review"] } },
    );
  });

  it("resolves $tenant.id and keeps literals", () => {
    expect(
      buildReadConstraint(CONFIG, "posts", {
        user: { _id: "u3", role: "regional" },
        tenantId: "tenant-a",
      }),
    ).toEqual({ tenantId: "tenant-a", status: "published" });
  });

  it("is unrestricted for admins, unknown roles, empty rules, and disabled config", () => {
    expect(buildReadConstraint(CONFIG, "posts", { user: { _id: "a", role: "admin" } })).toBeNull();
    expect(buildReadConstraint(CONFIG, "posts", { user: { _id: "u", role: "writer" } })).toBeNull();
    expect(buildReadConstraint(CONFIG, "posts", { user: { _id: "u", role: "empty" } })).toBeNull();
    expect(buildReadConstraint(null, "posts", { user: editor })).toBeNull();
  });

  it("drops prototype-pollution keys", () => {
    expect(
      buildReadConstraint(
        { posts: { editor: { read: { __proto__: "x", authorId: "$user._id" } } } } as never,
        "posts",
        { user: editor },
      ),
    ).toEqual({ authorId: "user-1" });
  });
});

describe("mergeAccessConstraint", () => {
  it("keeps the security constraint on the left of $and", () => {
    const merged = mergeAccessConstraint({ status: "draft" }, { authorId: "user-1" });
    expect(merged).toEqual({ $and: [{ authorId: "user-1" }, { status: "draft" }] });
    // A caller-supplied field of the same name cannot widen the scope.
    expect(merged).not.toHaveProperty("authorId", "anyone");
  });

  it("returns the untouched side when one side is empty", () => {
    expect(mergeAccessConstraint({ status: "draft" }, null)).toEqual({ status: "draft" });
    expect(mergeAccessConstraint(null, { authorId: "u" })).toEqual({ authorId: "u" });
    expect(mergeAccessConstraint(null, null)).toEqual({});
  });
});

describe("rowMatchesConstraint", () => {
  it("matches equality, $in, and $and", () => {
    expect(rowMatchesConstraint({ authorId: "u1" }, { authorId: "u1" })).toBe(true);
    expect(rowMatchesConstraint({ authorId: "u2" }, { authorId: "u1" })).toBe(false);
    expect(
      rowMatchesConstraint({ status: "draft" }, { status: { $in: ["draft", "review"] } }),
    ).toBe(true);
    expect(
      rowMatchesConstraint(
        { id: { _id: "u1" }, status: "draft" },
        { $and: [{ authorId: { $in: ["u1"] } }, { status: "draft" }] },
      ),
    ).toBe(false); // authorId missing — never treat a missing field as a match
  });

  it("compares an embedded {_id} owner object", () => {
    expect(rowMatchesConstraint({ authorId: { _id: "u1" } }, { authorId: "u1" })).toBe(true);
  });

  it("passes rows through when no constraint is configured", () => {
    expect(rowMatchesConstraint({ anything: 1 }, null)).toBe(true);
    expect(rowMatchesConstraint({ anything: 1 }, {})).toBe(true);
  });
});

describe("bucket3-sandbox-access-temporal", () => {
  describe("Bucket 3 security & governance", () => {
    it("validates plugin sandbox manifests and blocks protected/undeclared operations", () => {
      expect(() =>
        validatePluginManifest("rogue", {
          sandbox: { collections: { read: ["users"] } },
        }),
      ).toThrow(/protected collection/i);

      const mockAdapter = {
        crud: {
          findMany: vi.fn(async () => ({ success: true, data: [] })),
          insert: vi.fn(async () => ({ success: true, data: {} })),
          delete: vi.fn(async () => ({ success: true, data: {} })),
        },
      } as unknown as IDBAdapter;

      const { adapter } = createScopedDbAdapter(mockAdapter, "analytics", {
        capabilities: ["db:read"],
        sandbox: {
          collections: { read: ["posts"] },
          net: { allowHosts: ["api.example.com", "*.trusted.dev"] },
          fs: { readPaths: ["media/exports"] },
          env: ["ANALYTICS_KEY"],
        },
      });

      // Allowed collection read
      expect(() => adapter.crud.findMany("posts", {})).not.toThrow();
      // Blocked undeclared collection read
      expect(() => adapter.crud.findMany("orders", {})).toThrow(/denied read/i);
      // Blocked missing db:write capability
      expect(() => adapter.crud.insert("plugin_analytics_events", {})).toThrow(
        /without "db:write"/i,
      );
      // Blocked protected collection even when db:read exists
      expect(() => adapter.crud.findMany("audit_logs", {})).toThrow(/protected collection/i);

      // Network host allowlist
      expect(
        assertPluginNetworkAllowed("analytics", "https://sub.trusted.dev/v1", {
          capabilities: ["network:fetch"],
          sandbox: { net: { allowHosts: ["*.trusted.dev"] } },
        }).hostname,
      ).toBe("sub.trusted.dev");
      expect(() =>
        assertPluginNetworkAllowed("analytics", "https://evil.internal/steal", {
          capabilities: ["network:fetch"],
          sandbox: { net: { allowHosts: ["*.trusted.dev"] } },
        }),
      ).toThrow(/allowHosts/i);

      // Filesystem traversal guard
      expect(() =>
        assertPluginFsAllowed("analytics", "../../etc/passwd", "read", {
          capabilities: ["file:read"],
          sandbox: { fs: { readPaths: ["media/exports"] } },
        }),
      ).toThrow(/outside sandbox roots/i);

      // Env variable allowlist
      expect(() =>
        readSandboxedEnv("analytics", "JWT_SECRET_KEY", { sandbox: { env: ["PUBLIC_ID"] } }),
      ).toThrow(/undeclared environment variable/i);
    });

    it("enforces create/update/delete operation ACCESS_RULES with 403 fail-closed on create violations", () => {
      const config: AccessRuleConfig = {
        posts: {
          editor: {
            read: { authorId: "$user._id" },
            create: { authorId: "$user._id", department: "editorial" },
            update: { authorId: "$user._id" },
            delete: { authorId: "$user._id", status: "draft" },
          },
        },
      };
      const ctx = { user: { _id: "u-editor-1", role: "editor" }, role: "editor", tenantId: "t1" };

      expect(buildOperationConstraint(config, "posts", "delete", ctx)).toEqual({
        authorId: "u-editor-1",
        status: "draft",
      });

      expect(() =>
        assertCreateAccessAllowed(
          "posts",
          { authorId: "u-editor-1", department: "editorial" },
          ctx,
          config,
        ),
      ).not.toThrow();

      expect(() =>
        assertCreateAccessAllowed(
          "posts",
          { authorId: "u-other", department: "editorial" },
          ctx,
          config,
        ),
      ).toThrow(/ACCESS_RULE|forbids/i);
    });

    it("reconstructs temporal snapshots by revision number and ISO timestamp with omit masking", async () => {
      const schema = {
        _id: "posts",
        name: "Posts",
        revision: true,
        fields: [
          {
            db_fieldName: "title",
            label: "Title",
            required: true,
            translated: false,
            widget: {} as any,
          },
          {
            db_fieldName: "internalToken",
            label: "Internal Token",
            omit: true,
            required: false,
            translated: false,
            widget: {} as any,
          },
        ],
      } as Schema;

      const historyItems = [
        {
          version: 2,
          createdAt: "2026-11-20T12:00:00.000Z",
          data: { _delta: true, changes: { title: "Title v2", internalToken: "secret-v2" } },
        },
        {
          version: 1,
          createdAt: "2026-11-10T10:00:00.000Z",
          data: { title: "Title v1", internalToken: "secret-v1" },
        },
      ];

      const adapter = {
        content: {
          revisions: {
            get: vi.fn(async (_id: string, version: number) => ({
              success: true,
              data: historyItems.find((r) => r.version === version) ?? null,
            })),
            getHistory: vi.fn(async () => ({
              success: true,
              data: { items: historyItems, total: 2 },
            })),
          },
        },
      } as unknown as IDBAdapter;

      const ctx = {
        _dbAdapter: adapter,
        schemaOf: vi.fn(async () => schema),
        getCollectionName: (id: string) => `collection_${id}`,
        findById: vi.fn(async () => ({ success: true, data: { _id: "e1", title: "Live Title" } })),
      };

      const atV1 = await executeFindByIdAsOf(ctx, "posts", "e1", "1", {
        user: { _id: "u1", role: "editor" },
      });
      expect((atV1.data as Record<string, unknown>).title).toBe("Title v1");
      expect((atV1.data as Record<string, unknown>)._revisionVersion).toBe(1);
      expect((atV1.data as Record<string, unknown>).internalToken).toBeUndefined();

      const atTimestamp = await executeFindByIdAsOf(
        ctx,
        "posts",
        "e1",
        "2026-11-21T00:00:00.000Z",
        {
          user: { _id: "u1", role: "editor" },
        },
      );
      expect((atTimestamp.data as Record<string, unknown>).title).toBe("Title v2");
      expect((atTimestamp.data as Record<string, unknown>)._revisionVersion).toBe(2);
    });
  });
});
