/**
 * @file tests/unit/auth/auth-user-deletion.test.ts
 * @description Relational auth cascading deletion and last-administrator guard.
 *
 * Features:
 * - cascading-deletion: merged suite preserved verbatim under its stem describe
 * - last-admin-guard: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { RelationalAuthModule } from "@src/databases/core/relational-auth";
import { AuthNamespace } from "@src/services/sdk/namespaces/auth-namespace";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { User } from "@src/databases/auth/types";

describe("cascading-deletion", () => {
  describe("RelationalAuthModule — Cascading Deletion", () => {
    let authModule: any;
    let mockAdapter: any;
    let mockSchema: any;
    let mockDb: any;
    let deleteCalls: string[];

    beforeEach(() => {
      deleteCalls = [];

      mockDb = {
        delete: vi.fn((table: any) => {
          deleteCalls.push(table._id || table);
          return mockDb;
        }),
        where: vi.fn().mockReturnThis(),
        run: vi.fn().mockResolvedValue({ changes: 1 }),
      };

      mockAdapter = {
        wrap: vi.fn((cb: any) => cb()),
        transaction: vi.fn(async (cb: any) => {
          const tx = { ...mockDb };
          return cb(tx);
        }),
      };

      mockSchema = {
        authUsers: { _id: "users_table" },
        authSessions: { _id: "sessions_table", userId: "sessions_userId" },
        authTokens: { _id: "tokens_table", userId: "tokens_userId" },
      };

      authModule = new (RelationalAuthModule as any)(mockAdapter, mockSchema);
    });

    it("should delete user + sessions + tokens in a single transaction", async () => {
      const result = await authModule.deleteUsers(["u1", "u2"]);
      expect(result.success).toBe(true);
      expect(mockAdapter.transaction).toHaveBeenCalledTimes(1);
      // All three tables must be touched
      expect(deleteCalls).toContain("sessions_table");
      expect(deleteCalls).toContain("tokens_table");
      expect(deleteCalls).toContain("users_table");
    });

    it("should delete in correct order for FK constraints (sessions → tokens → users)", async () => {
      await authModule.deleteUsers(["u1"]);
      const sessionIdx = deleteCalls.indexOf("sessions_table");
      const tokenIdx = deleteCalls.indexOf("tokens_table");
      const userIdx = deleteCalls.indexOf("users_table");
      // Sessions and tokens must be before users (FK cascade)
      expect(sessionIdx).toBeLessThan(userIdx);
      expect(tokenIdx).toBeLessThan(userIdx);
    });

    it("should handle deletion failure gracefully", async () => {
      mockDb.run.mockRejectedValueOnce(new Error("FK violation"));
      const result = await authModule.deleteUsers(["u1"]);
      expect(result).toBeDefined();
      expect(mockAdapter.transaction).toHaveBeenCalled();
    });

    it("should handle empty userIds array gracefully", async () => {
      const result = await authModule.deleteUsers([]);
      expect(result.success).toBe(true);
      expect(mockAdapter.transaction).toHaveBeenCalled();
    });

    it("should handle single user deletion", async () => {
      const result = await authModule.deleteUsers(["single_user"]);
      expect(result.success).toBe(true);
      expect(mockDb.where).toHaveBeenCalled();
    });

    it("should handle large batch deletion", async () => {
      const hundredUsers = Array.from({ length: 100 }, (_, i) => `user_${i}`);
      const result = await authModule.deleteUsers(hundredUsers);
      expect(result.success).toBe(true);
      expect(mockAdapter.transaction).toHaveBeenCalledTimes(1);
    });
  });
});

describe("last-admin-guard", () => {
  function adminUser(id: string, tenantId: string | null, blocked = false): User {
    return {
      _id: id as DatabaseId,
      email: `${id}@test.de`,
      role: "admin",
      isAdmin: true,
      blocked,
      tenantId: tenantId as DatabaseId | null,
    } as User;
  }

  function createFakeAuth(users: User[]) {
    const byId = new Map(users.map((user) => [String(user._id), user]));
    return {
      getUserById: vi.fn(async (id: string) => ({
        success: true,
        data: byId.get(String(id)) ?? null,
      })),
      getAllUsers: vi.fn(async () => ({ success: true, data: users })),
      deleteUser: vi.fn(async () => ({ success: true })),
      deleteUsers: vi.fn(async () => ({ success: true, data: { deletedCount: 1 } })),
      blockUsers: vi.fn(async () => ({ success: true, data: { modifiedCount: 1 } })),
    };
  }

  function namespaceFor(users: User[]) {
    const auth = createFakeAuth(users);
    const namespace = new AuthNamespace({ auth } as unknown as IDBAdapter);
    return { auth, namespace };
  }

  describe("AuthNamespace — last-admin guard", () => {
    it("refuses to delete the only admin in a tenant", async () => {
      const { auth, namespace } = namespaceFor([adminUser("admin-1", "tenant-1")]);

      const result = await namespace.deleteUser("admin-1", { tenantId: "tenant-1" as DatabaseId });

      expect(result.success).toBe(false);
      if (result.success) throw new Error("expected the guard to reject the delete");
      expect(result.error.code).toBe("LAST_ADMIN");
      expect(auth.deleteUser).not.toHaveBeenCalled();
    });

    it("allows deleting an admin while another active admin remains", async () => {
      const { auth, namespace } = namespaceFor([
        adminUser("admin-1", "tenant-1"),
        adminUser("admin-2", "tenant-1"),
      ]);

      const result = await namespace.deleteUser("admin-1", { tenantId: "tenant-1" as DatabaseId });

      expect(result.success).toBe(true);
      expect(auth.deleteUser).toHaveBeenCalledTimes(1);
    });

    it("ignores a blocked admin when counting remaining administrators", async () => {
      const { auth, namespace } = namespaceFor([
        adminUser("admin-1", "tenant-1"),
        adminUser("admin-2", "tenant-1", true),
      ]);

      const result = await namespace.deleteUser("admin-1", { tenantId: "tenant-1" as DatabaseId });

      expect(result.success).toBe(false);
      if (result.success) throw new Error("expected the guard to reject the delete");
      expect(result.error.code).toBe("LAST_ADMIN");
      expect(auth.deleteUser).not.toHaveBeenCalled();
    });

    it("refuses a batch delete that removes the final admin", async () => {
      const { auth, namespace } = namespaceFor([adminUser("admin-1", "tenant-1")]);

      const result = await namespace.batchAction(["admin-1"], "delete", {
        tenantId: "tenant-1" as DatabaseId,
      });

      expect(result.success).toBe(false);
      if (result.success) throw new Error("expected the guard to reject the batch");
      expect(result.error.code).toBe("LAST_ADMIN");
      expect(auth.deleteUsers).not.toHaveBeenCalled();
    });

    it("refuses a batch block that disables the final admin", async () => {
      const { auth, namespace } = namespaceFor([adminUser("admin-1", "tenant-1")]);

      const result = await namespace.batchAction(["admin-1"], "block", {
        tenantId: "tenant-1" as DatabaseId,
      });

      expect(result.success).toBe(false);
      if (result.success) throw new Error("expected the guard to reject the block");
      expect(result.error.code).toBe("LAST_ADMIN");
      expect(auth.blockUsers).not.toHaveBeenCalled();
    });

    it("refuses to remove the last global admin (null tenant scope)", async () => {
      const { auth, namespace } = namespaceFor([
        adminUser("global-admin", null),
        adminUser("tenant-admin", "tenant-2"),
      ]);

      const result = await namespace.deleteUser("global-admin");

      expect(result.success).toBe(false);
      if (result.success) throw new Error("expected the guard to reject the delete");
      expect(result.error.code).toBe("LAST_ADMIN");
      expect(auth.deleteUser).not.toHaveBeenCalled();
    });

    it("guards the target tenant when a global caller deletes its last admin", async () => {
      const { auth, namespace } = namespaceFor([
        adminUser("tenant-admin", "tenant-1"),
        adminUser("other-admin", "tenant-2"),
      ]);

      const result = await namespace.deleteUser("tenant-admin");

      expect(result.success).toBe(false);
      if (result.success) throw new Error("expected the guard to reject the delete");
      expect(result.error.code).toBe("LAST_ADMIN");
      expect(auth.deleteUser).not.toHaveBeenCalled();
    });

    it("does not block mutations of non-admin users", async () => {
      const editor = {
        _id: "editor-1" as DatabaseId,
        email: "editor@test.de",
        role: "editor",
        blocked: false,
        tenantId: "tenant-1" as DatabaseId,
      } as User;
      const { auth, namespace } = namespaceFor([editor]);

      const result = await namespace.deleteUser("editor-1", { tenantId: "tenant-1" as DatabaseId });

      expect(result.success).toBe(true);
      expect(auth.deleteUser).toHaveBeenCalledTimes(1);
    });
  });
});
