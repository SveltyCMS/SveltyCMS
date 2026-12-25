/**
 * @file tests/integration/api/auth-lockout.test.ts
 * @description Account-lockout contract for POST /api/auth/login.
 *
 * Pinned against the real harness:
 * - attempts 1–5 (wrong password) → 401 "Invalid credentials"
 * - attempt 6 (and a correct password while locked) → 401 with the lockout
 *   message and no session cookie
 *
 * The fixture user is seeded through `POST /api/testing` so a failed user
 * creation cannot silently masquerade as a lockout (404/unknown-user also
 * returns 401 "Invalid credentials" on every attempt). Requests deliberately
 * omit `X-Test-Security`: forcing the WAF rate limiter throttled the 6th
 * request with 429 before the account-lockout branch could be exercised.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import {
  cleanupTestDatabase,
  prepareAuthenticatedContext,
  testingAction,
} from "../helpers/test-setup";
import { expectErrorResult } from "../helpers/negative-assertions";
import { generateUUID } from "@src/utils/native-utils";

const API_BASE_URL = getApiBaseUrl();
const LOCKOUT_MESSAGE = /^Account is temporarily locked\. Please try again in \d+ minutes\.$/;

afterAll(async () => {
  await cleanupTestDatabase();
});

describe("Authentication Lockout Integration", () => {
  let testUserEmail: string;
  const testUserPassword = "Password123!";

  beforeAll(async () => {
    await waitForServer();
    // Seed the DB and get an admin session via the standard helper.
    await prepareAuthenticatedContext();
    testUserEmail = `lockout-test-${generateUUID()}@example.com`;

    // Seed a real, login-capable user through the documented test API.
    await testingAction("seed", {
      email: testUserEmail,
      password: testUserPassword,
      username: `lockout_user_${Date.now()}`,
      role: "editor",
    });
  }, 120_000);

  it("locks the account after 5 failed login attempts", async () => {
    const loginUrl = `${API_BASE_URL}/api/auth/login`;

    // 1. Five wrong-password attempts: 401 Invalid credentials, no session cookie.
    for (let i = 0; i < 5; i++) {
      const res = await safeFetch(loginUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: testUserEmail, password: "WrongPassword123!" }),
        skipTestSecret: true,
      });
      const body = await res.json();
      expectErrorResult(
        { status: res.status, body },
        { status: 401, code: "INTERNAL_ERROR", message: "Invalid credentials" },
        `failed login attempt ${i + 1}`,
      );
      expect(
        res.headers.get("set-cookie") ?? "",
        "failed login must not set a session",
      ).not.toMatch(/auth_sessions/i);
    }

    // 2. Six failed attempt: the account is now locked (the 5th failure armed it).
    const lockoutRes = await safeFetch(loginUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: testUserEmail, password: "WrongPassword123!" }),
      skipTestSecret: true,
    });
    const lockoutBody = await lockoutRes.json();
    expectErrorResult(
      { status: lockoutRes.status, body: lockoutBody },
      { status: 401, code: "INTERNAL_ERROR", message: LOCKOUT_MESSAGE },
      "6th failed login attempt",
    );
    expect(
      lockoutRes.headers.get("set-cookie") ?? "",
      "locked login must not set a session",
    ).not.toMatch(/auth_sessions/i);

    // 3. Correct password while locked must still fail with the lockout message.
    const correctRes = await safeFetch(loginUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: testUserEmail, password: testUserPassword }),
      skipTestSecret: true,
    });
    const correctBody = await correctRes.json();
    expectErrorResult(
      { status: correctRes.status, body: correctBody },
      { status: 401, code: "INTERNAL_ERROR", message: LOCKOUT_MESSAGE },
      "correct password while locked",
    );
    expect(
      correctRes.headers.get("set-cookie") ?? "",
      "locked correct-password login must not set a session",
    ).not.toMatch(/auth_sessions/i);
  });
});
