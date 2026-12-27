/**
 * @file tests/unit/routes/redirects-remote-admin.test.ts
 * @description Behavior contract for redirects remote commands — non-admin callers are rejected with 403.
 */

import { describe, it, expect, vi } from "vitest";

const nonAdminLocals = vi.hoisted(() => ({
  user: { _id: "u2", email: "editor@example.com", role: "editor" },
  isAdmin: false,
  tenantId: "tenant-a",
}));

vi.mock("$app/server", () => ({
  command: (_schema: unknown, handler: (...args: unknown[]) => unknown) => handler,
  getRequestEvent: () => ({ locals: nonAdminLocals }),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    crud: {
      insert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      findMany: vi.fn(),
    },
  },
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class {},
}));

vi.mock("@src/services/cache/redirect-cache.server", () => ({
  invalidateRedirectCache: vi.fn(),
}));

import { deleteRedirect, saveRedirect } from "@src/routes/(app)/config/redirects/redirects.remote";

describe("redirects remote admin gate", () => {
  it("rejects non-admin saveRedirect with 403", async () => {
    await expect(
      saveRedirect({ from: "/a", to: "/b", type: 301, active: true, isRegex: false }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("rejects non-admin deleteRedirect with 403", async () => {
    await expect(deleteRedirect("redirect-1")).rejects.toMatchObject({ status: 403 });
  });
});
