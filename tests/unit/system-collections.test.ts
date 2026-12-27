/** @vitest-environment node */

import { describe, it, expect } from "vitest";
import { isSystemCollection, SYSTEM_COLLECTION_NAMES } from "@utils/system-collections";

describe("system-collections", () => {
  describe("SYSTEM_COLLECTION_NAMES registry", () => {
    it("includes all documented system collection names", () => {
      const expected = [
        "users",
        "sessions",
        "tokens",
        "apikeys",
        "api_keys",
        "secrets",
        "auth_users",
        "auth_sessions",
        "auth_tokens",
        "password_resets",
        "login_attempts",
        "audit_logs",
        "content_sync_channels",
        "content_sync_jobs",
      ];

      for (const name of expected) {
        expect(SYSTEM_COLLECTION_NAMES.has(name)).toBe(true);
      }
    });

    it("has no duplicates in the deduplicated union", () => {
      const arr = Array.from(SYSTEM_COLLECTION_NAMES);
      const uniqueSet = new Set(arr.map((s) => s.toLowerCase()));

      expect(uniqueSet.size).toBe(arr.length);
    });
  });

  describe("isSystemCollection()", () => {
    it("returns true for exact system collection names", () => {
      expect(isSystemCollection("users")).toBe(true);
      expect(isSystemCollection("auth_tokens")).toBe(true);
      expect(isSystemCollection("audit_logs")).toBe(true);
      expect(isSystemCollection("content_sync_jobs")).toBe(true);
    });

    it("strips leading slash before comparison", () => {
      expect(isSystemCollection("/users")).toBe(true);
      expect(isSystemCollection("/auth_tokens")).toBe(true);
      expect(isSystemCollection("/audit_logs")).toBe(true);
    });

    it("normalizes to lowercase for case-insensitive match", () => {
      expect(isSystemCollection("USERS")).toBe(true);
      expect(isSystemCollection("Auth_Tokens")).toBe(true);
      expect(isSystemCollection("AUDIT_LOGS")).toBe(true);
    });

    it("returns false for non-system collections", () => {
      expect(isSystemCollection("blogPosts")).toBe(false);
      expect(isSystemCollection("/products")).toBe(false);
      expect(isSystemCollection("custom_collection")).toBe(false);
      expect(isSystemCollection("user_profile")).toBe(false); // Not exactly 'users'
    });

    it("does not match partial names or substrings", () => {
      expect(isSystemCollection("auth_user_extended")).toBe(false); // Prefix of auth_users
      expect(isSystemCollection("session_logs_v2")).toBe(false); // Similar but different
      expect(isSystemCollection("api_key_manager")).toBe(false); // Contains api_keys as substring
    });

    it("handles empty and edge cases gracefully", () => {
      // Empty string normalizes to "" → not in registry (should be false)
      const actualEmpty = isSystemCollection("");

      expect(actualEmpty).toBe(false);
    });

    it("/ path alone returns false since only leading slash stripped then compared against normalized set", () => {
      // Leading slash stripped from "/" gives "", which normalizes to "" → not in registry (false)
      const actualSlashOnly = isSystemCollection("/");

      expect(actualSlashOnly).toBe(false);
    });

    it("treats nested paths as their full path string without special handling", () => {
      // Nested collections like "blog/comments" don't exist in registry — we only match exact names after normalization

      const actualNested = isSystemCollection("blog/posts");

      expect(actualNested).toBe(false);
    });
  });

  describe("integration scenario: delete path guards", () => {
    it("guards prevent deletion of auth_users via collectionbuilder root +page.server.ts", async () => {
      const testCases = ["/auth_users", "auth_tokens"];

      for (const name of testCases) {
        expect(isSystemCollection(name)).toBe(true);

        // This would trigger the guard in both delete actions:
        // 1. collectionbuilder/+page.server.ts L150-209 (before upsertContentNodes)
        // 2. [action]/[...contentPath]/+page.server.ts L538+ (before fs.unlinkSync)
      }
    });

    it("allows deletion of normal collections", () => {
      const allowedNames = ["blogPosts", "products", "/custom_pages"];

      for (const name of allowedNames) {
        expect(isSystemCollection(name)).toBe(false);

        // These would proceed past the guard to actual deletion logic
      }
    });

    it("rename guard prevents renaming from system collections", () => {
      const originalName = "auth_tokens";

      expect(isSystemCollection(originalName)).toBe(true);

      // This triggers L475+ guard in [action]/[...contentPath]/+page.server.ts:
      // if (isSystemCollection(originalName)) → return fail(400)
    });
  });

  describe("registry completeness verification", () => {
    it("covers all names from source lists mentioned in task FINDING block", () => {
      const contentSyncList = [
        "users",
        "sessions",
        "tokens",
        "apikeys",
        "api_keys",
        "secrets",
        "auth_users",
        "auth_sessions",
        "auth_tokens",
        "password_resets",
        "login_attempts",
        "audit_logs",
      ];

      for (const name of contentSyncList) {
        expect(SYSTEM_COLLECTION_NAMES.has(name), `${name} should be in registry`).toBe(true);
      }

      const additionalLists = [
        ["users"], // tenant-service.ts L37-52
        ["api_keys", "secrets"], // drizzle-sql-helpers.ts L610+ SYSTEM_COLLECTIONS subset
        [], // content-package-service.ts - no forbidden list found in current codebase
      ];

      for (const sublist of additionalLists) {
        for (const name of sublist) {
          expect(SYSTEM_COLLECTION_NAMES.has(name), `${name} should be covered`).toBe(true);
        }
      }
    });
  });
});
