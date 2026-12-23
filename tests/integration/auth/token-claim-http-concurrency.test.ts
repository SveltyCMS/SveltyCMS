/**
 * @file tests/integration/auth/token-claim-http-concurrency.test.ts
 * @description HTTP-level concurrency for one-time auth token consumption.
 *
 * Fires two parallel requests that redeem the SAME token through the real
 * SvelteKit routes against the real adapter:
 * - magic link: `GET /login?magic_token=…&email=…` →
 *   exactly one 303 redirect with a session cookie and exactly one active
 *   session row; the other request renders the login page (200) without a
 *   session cookie.
 * - password reset: `POST /login?/resetPW` (form action) →
 *   exactly one 303 to `/login?reset=success`, one 400 rejection, no session
 *   cookie, the token is spent, and the new password is the one that logs in.
 *
 * Uses the preview server started by `scripts/runs/run-integration.ts` and the
 * shared test database (same pattern as tests/integration/api/auth-mfa-login.test.ts).
 *
 * ### Features:
 * - two parallel GET /login?magic_token=… requests → one 303 + one session row
 * - two parallel POST /login?/resetPW requests → one 303 + one 400, password rotated
 * - asserts no session cookie on rejected requests and spent-token state in the DB
 *
 * Run: bun run test:integration:sqlite -- tests/integration/auth/token-claim-http-concurrency.test.ts
 * Matrix: DB_TYPE=sqlite|postgresql|mariadb|mongodb
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  DatabaseAdapter,
  DatabaseId,
  DatabaseResult,
  ISODateString,
} from "@src/databases/db-interface";
import { ensureFullInitialization, getDb } from "@src/databases/db";
import { assertRealAdapter } from "@tests/helpers/assert-real-adapter";
import { generateUUID } from "@utils/native-utils";
import { getApiBaseUrl, safeFetch, waitForServer } from "../helpers/server";
import { prepareAuthenticatedContext } from "../helpers/test-setup";

const API_BASE_URL = getApiBaseUrl();
const TOKEN_TTL_MS = 10 * 60_000;
const SESSION_COOKIE_RE = /(?:^|[;,\s])(?:__Host-|__Secure-)?auth_sessions=/m;

interface TestUser {
  userId: DatabaseId;
  email: string;
}

let db: DatabaseAdapter;
const createdUserIds: DatabaseId[] = [];
const createdTokenIds: DatabaseId[] = [];

function suffix(): string {
  return generateUUID().slice(0, 12);
}

function futureIso(offsetMs = TOKEN_TTL_MS): ISODateString {
  return new Date(Date.now() + offsetMs).toISOString() as ISODateString;
}

function hasSessionCookie(response: Response): boolean {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const raw = `${headers.getSetCookie?.().join("\n") ?? ""}\n${response.headers.get("set-cookie") ?? ""}`;
  return SESSION_COOKIE_RE.test(raw);
}

async function createUser(label: string, password?: string): Promise<TestUser> {
  const marker = suffix();
  const email = `token-claim-http-${label}-${marker}@example.test`;
  const result = await db.auth.createUser({
    _id: generateUUID() as DatabaseId,
    email,
    username: `claim_http_${label}_${marker.slice(0, 8)}`,
    role: "user",
    tenantId: null,
    ...(password ? { password } : {}),
  });
  if (!result.success) throw new Error(`createUser failed: ${result.message}`);
  createdUserIds.push(result.data._id);
  return { userId: result.data._id, email: result.data.email ?? email };
}

async function createToken(user: TestUser, type: string): Promise<string> {
  const result = await db.auth.createToken({
    user_id: user.userId,
    email: user.email,
    expires: futureIso(),
    type,
    tenantId: null,
  });
  if (!result.success) throw new Error(`createToken failed: ${result.message}`);
  const token = result.data;

  const stored = await db.auth.getTokenByValue(token);
  if (stored.success && stored.data) createdTokenIds.push(stored.data._id);
  return token;
}

async function isValidToken(token: string, userId: DatabaseId, type: string): Promise<boolean> {
  const result: DatabaseResult<{ success: boolean }> = await db.auth.validateToken(
    token,
    userId,
    type,
  );
  if (!result.success) return false;
  return result.data.success === true;
}

function getMagicLink(email: string, token: string): Promise<Response> {
  const query = new URLSearchParams({ magic_token: token, email });
  return safeFetch(`${API_BASE_URL}/login?${query.toString()}`, {
    method: "GET",
    redirect: "manual",
    headers: { Accept: "text/html" },
    skipTestSecret: true,
  });
}

function postResetPassword(input: {
  email: string;
  token: string;
  password: string;
}): Promise<Response> {
  return safeFetch(`${API_BASE_URL}/login?/resetPW`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "text/html",
    },
    body: new URLSearchParams({
      email: input.email,
      token: input.token,
      password: input.password,
      confirmPassword: input.password,
    }),
    skipTestSecret: true,
  });
}

beforeAll(async () => {
  await waitForServer();
  // Reset + seed the shared harness DB so the system is past setup and login
  // routes render instead of redirecting to /setup (same pattern as
  // tests/integration/api/auth-mfa-login.test.ts).
  await prepareAuthenticatedContext();
  await ensureFullInitialization();
  db = getDb() as DatabaseAdapter;
  assertRealAdapter(db);
}, 180_000);

afterAll(async () => {
  if (!db) return;
  try {
    if (createdTokenIds.length > 0) await db.auth.deleteTokens(createdTokenIds);
  } catch {
    /* catch-allow: best-effort cleanup of fixtures already removed by a claim */
  }
  for (const userId of createdUserIds) {
    try {
      await db.auth.deleteUserAndSessions(userId);
    } catch {
      /* catch-allow: best-effort cleanup; user may already be gone */
    }
  }
}, 60_000);

describe("one-time token redemption over HTTP — concurrency", () => {
  it("lets exactly one of two parallel magic-link verifications mint a session", async () => {
    const user = await createUser("magic");
    const token = await createToken(user, "magic_link");

    const responses = await Promise.all([
      getMagicLink(user.email, token),
      getMagicLink(user.email, token),
    ]);

    const statuses = responses.map((response) => response.status);
    const winners = responses.filter((response) => response.status === 303);
    const losers = responses.filter((response) => response.status !== 303);

    expect(winners, `expected one 303 winner, statuses=${statuses.join(",")}`).toHaveLength(1);
    expect(winners[0].headers.get("location")).toBeTruthy();
    expect(hasSessionCookie(winners[0]), "winning magic-link response must set a session").toBe(
      true,
    );

    expect(losers, `expected one non-redirect loser, statuses=${statuses.join(",")}`).toHaveLength(
      1,
    );
    expect(losers[0].status, `loser status=${losers[0].status}`).toBe(200);
    expect(hasSessionCookie(losers[0]), "rejected magic-link must not set a session").toBe(false);

    const sessions = await db.auth.getActiveSessions(user.userId);
    expect(sessions.success, sessions.success ? "" : sessions.message).toBe(true);
    if (sessions.success) expect(sessions.data).toHaveLength(1);

    expect(await isValidToken(token, user.userId, "magic_link")).toBe(false);
  }, 120_000);

  it("lets exactly one of two parallel password-reset submissions rotate the password", async () => {
    const oldPassword = "OldClaimPassword123!";
    const newPassword = "NewClaimPassword456!";
    const user = await createUser("reset", oldPassword);
    const token = await createToken(user, "password_reset");

    const responses = await Promise.all([
      postResetPassword({ email: user.email, token, password: newPassword }),
      postResetPassword({ email: user.email, token, password: newPassword }),
    ]);

    const statuses = responses.map((response) => response.status);
    const winners = responses.filter((response) => response.status === 303);
    const losers = responses.filter((response) => response.status === 400);

    expect([...statuses].sort(), `expected [303, 400], got ${statuses.join(",")}`).toEqual([
      303, 400,
    ]);
    expect(winners).toHaveLength(1);
    expect(winners[0].headers.get("location")).toContain("reset=success");
    expect(losers).toHaveLength(1);

    // Password reset never logs the caller in.
    expect(hasSessionCookie(winners[0]), "reset redirect must not set a session").toBe(false);
    expect(hasSessionCookie(losers[0]), "rejected reset must not set a session").toBe(false);

    expect(await isValidToken(token, user.userId, "password_reset")).toBe(false);

    const login = await safeFetch(`${API_BASE_URL}/api/user/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: API_BASE_URL },
      skipTestSecret: true,
      body: JSON.stringify({ email: user.email, password: newPassword }),
    });
    expect(login.status, `login with the rotated password failed: HTTP ${login.status}`).toBe(200);
  }, 120_000);
});
