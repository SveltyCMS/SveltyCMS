/**
 * @file tests/unit/routes/api-keys-handler.test.ts
 * @description Unit tests for API key admin handler.
 *
 * Features:
 * - GET lists keys without leaking the hash field
 * - POST returns the plaintext key exactly once and omits the stored hash
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeRouteEvent } from "./helpers/request-event";

const dbMocks = vi.hoisted(() => ({
  auth: {
    listApiKeys: vi.fn(),
    createApiKey: vi.fn(),
    getApiKeyById: vi.fn(),
    revokeApiKey: vi.fn(),
  },
}));

vi.mock("@src/databases/db", () => ({
  auth: dbMocks.auth,
  getDbInitPromise: vi.fn().mockResolvedValue(null),
}));

vi.mock("@src/databases/auth/api-keys", () => ({
  generateApiKey: vi.fn(() => ({
    full: "sck_test_full_key_value",
    prefix: "sck_test",
    hash: "hashed-value",
  })),
}));

import { handleApiKeyRoutes } from "@src/routes/api/[...path]/handlers/tokens";

function mockEvent(method: string, user: Record<string, unknown>, body?: unknown) {
  return makeRouteEvent({ method, path: "api-keys", body, user, isAdmin: true });
}

describe("handleApiKeyRoutes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("GET should list keys without hash field", async () => {
    dbMocks.auth.listApiKeys.mockResolvedValue({
      success: true,
      data: [
        {
          _id: "k1",
          name: "CI",
          hash: "secret-hash",
          prefix: "sck_abcd",
          userId: "u1",
          permissions: [],
          scopes: [],
          revoked: false,
          usageCount: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    const res = await handleApiKeyRoutes(
      mockEvent("GET", { _id: "u1", role: "admin" }),
      "global" as never,
      ["api-keys"],
    );
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data[0].hash).toBeUndefined();
    expect(body.data[0].prefix).toBe("sck_abcd");
  });

  it("POST should return plaintext key once", async () => {
    dbMocks.auth.createApiKey.mockResolvedValue({
      success: true,
      data: {
        _id: "k2",
        name: "Deploy",
        hash: "hashed",
        prefix: "sck_test",
        userId: "u1",
        permissions: [],
        scopes: [],
        revoked: false,
        usageCount: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });

    const res = await handleApiKeyRoutes(
      mockEvent("POST", { _id: "u1", role: "admin" }, { name: "Deploy" }),
      "global" as never,
      ["api-keys"],
    );
    const body = await res.json();
    expect(body.data.key).toBe("sck_test_full_key_value");
    expect(body.data.hash).toBeUndefined();
  });
});
