/**
 * @file tests/integration/api/auth-mfa-login.test.ts
 * @description End-to-end HTTP regression for role-mandated MFA login.
 *
 * Creates a role with `mfaRequired: true`, assigns a user to it, then posts
 * real credentials to `POST /api/auth/login`. The API must answer 401 with a
 * pending-2FA challenge and MUST NOT set a session cookie — the pre-hardening
 * API login minted a session for any valid password.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import { prepareAuthenticatedContext } from "../helpers/test-setup";
import { generateUUID } from "@src/utils/native-utils";
import { ensureFullInitialization, getDb } from "@src/databases/db";
import type { DatabaseAdapter, DatabaseId } from "@src/databases/db-interface";
import { assertRealAdapter } from "@tests/helpers/assert-real-adapter";

const API_BASE_URL = getApiBaseUrl();

describe("Authentication MFA login integration", () => {
  const password = "Password123!";
  const email = `mfa-login-${generateUUID()}@example.com`;
  let authCookie: string;
  let db: DatabaseAdapter;
  let roleId: DatabaseId;
  let userId: DatabaseId | null = null;

  beforeAll(async () => {
    await waitForServer();
    authCookie = await prepareAuthenticatedContext();
    await ensureFullInitialization();
    db = (await getDb()) as DatabaseAdapter;
    assertRealAdapter(db);

    roleId = `mfa-required-${generateUUID().slice(0, 8)}` as DatabaseId;
    const roleResult = await db.auth.createRole({
      _id: roleId,
      name: `MFA Required ${roleId}`,
      description: "integration fixture",
      permissions: [],
      isAdmin: false,
      mfaRequired: true,
      tenantId: null,
    } as never);
    if (!roleResult.success) {
      throw new Error(roleResult.message ?? "role creation failed");
    }

    const createRes = await safeFetch(`${API_BASE_URL}/api/user`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: authCookie },
      body: JSON.stringify({
        email,
        password,
        username: `mfa_login_${Date.now()}`,
        role: roleId,
      }),
    });
    const created = (await createRes.json().catch(() => ({}))) as {
      data?: { _id?: string; user?: { _id?: string } };
    };
    userId = (created.data?._id ?? created.data?.user?._id ?? null) as DatabaseId | null;
    expect(createRes.ok, `user creation failed: HTTP ${createRes.status}`).toBe(true);
  });

  afterAll(async () => {
    if (db && userId) await db.auth.deleteUserAndSessions(userId).catch(() => undefined);
    if (db && roleId) await db.auth.deleteRole(roleId).catch(() => undefined);
  });

  it("returns 401 with a pending-2FA challenge and no session cookie for an MFA-required role", async () => {
    const res = await safeFetch(`${API_BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Test-Security": "true",
      },
      body: JSON.stringify({ email, password }),
      skipTestSecret: true,
    });

    const body = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      requires2FA?: boolean;
      pending2faToken?: string;
    };

    expect(res.status).toBe(401);
    expect(body.requires2FA).toBe(true);
    expect(typeof body.pending2faToken).toBe("string");
    expect(body.pending2faToken?.length).toBeGreaterThan(0);
    expect(res.headers.get("set-cookie") ?? "").not.toMatch(/session/i);
  });
});
