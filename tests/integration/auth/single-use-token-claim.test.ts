/**
 * @file tests/integration/auth/single-use-token-claim.test.ts
 * @description Real-adapter concurrency and type-isolation contract for single-use auth tokens.
 *
 * Regression guard for the audit finding "auth concurrency is untested": parallel
 * consumers of ONE one-time token (magic link, password reset, access) must be
 * claimed atomically by the REAL adapter. Exactly one caller wins, every other
 * caller gets the consumed/invalid failure code, and a claim attempt with the
 * wrong type or wrong user must neither succeed nor spend the token.
 *
 * No mocks: runs against whichever adapter `DB_TYPE` selects (SQLite, PostgreSQL,
 * MariaDB, MongoDB) and stays idempotent across the full matrix.
 *
 * ### Features:
 * - 12 parallel same-type claims for magic_link and password_reset → exactly one winner
 * - mixed-type parallel claims: only the token's own type can win
 * - type isolation both directions; wrong type/user claim leaves the token unconsumed
 * - adapter-aware cleanup of users, sessions and token rows in afterAll
 *
 * Run: DB_TYPE=sqlite bun run test:integration -- tests/integration/auth/single-use-token-claim.test.ts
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

/** Parallel claim attempts fired at one token per test. */
const CLAIM_CONCURRENCY = 12;
const TOKEN_TTL_MS = 10 * 60_000;

type ConsumeEnvelope = { status: boolean; message: string; code?: string };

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

const isMongo = (): boolean => db.type === "mongodb";

/** Failure codes a loser may report after another caller claimed the token. */
const parallelLoserCodes = (): string[] =>
  isMongo() ? ["TOKEN_NOT_FOUND"] : ["TOKEN_ALREADY_CONSUMED", "TOKEN_CLAIM_FAILED"];

/** Failure code for a claim whose user-id or type filter does not match the row. */
const filterMismatchCode = (): string => (isMongo() ? "TOKEN_NOT_FOUND" : "TOKEN_CLAIM_FAILED");

async function createUser(label: string): Promise<TestUser> {
  const marker = suffix();
  const email = `token-claim-${label}-${marker}@example.test`;
  // `_id` must be a real UUID: MariaDB/PostgreSQL store `user_id` as varchar(36).
  const result = await db.auth.createUser({
    _id: generateUUID() as DatabaseId,
    email,
    username: `claim_${label}_${marker.slice(0, 8)}`,
    role: "user",
    tenantId: null,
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

  // Remember the row id while the token is still unconsumed so afterAll can
  // remove the row even after a relational claim marks it consumed.
  const stored = await db.auth.getTokenByValue(token);
  if (stored.success && stored.data) createdTokenIds.push(stored.data._id);
  return token;
}

function normalizeConsume(result: DatabaseResult<ConsumeEnvelope>): ConsumeEnvelope {
  if (!result.success) {
    return { status: false, message: result.message, code: result.error.code };
  }
  const data = result.data as Partial<ConsumeEnvelope> | undefined;
  if (data && typeof data.status === "boolean") {
    return { status: data.status, message: data.message ?? "", code: data.code };
  }
  // MongoDB claims atomically by deleting the row and returns success with no payload.
  return { status: true, message: "Consumed" };
}

async function consume(
  token: string,
  userId: DatabaseId | undefined,
  type: string,
): Promise<ConsumeEnvelope> {
  return normalizeConsume(await db.auth.consumeToken(token, userId, type));
}

async function isValidToken(token: string, userId: DatabaseId, type: string): Promise<boolean> {
  const result = await db.auth.validateToken(token, userId, type);
  if (!result.success) return false;
  return result.data.success === true;
}

beforeAll(async () => {
  await ensureFullInitialization();
  db = getDb() as DatabaseAdapter;
  assertRealAdapter(db);
}, 120_000);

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

describe("single-use auth token claims — real adapter", () => {
  it(`allows exactly one of ${CLAIM_CONCURRENCY} parallel magic_link claims`, async () => {
    const user = await createUser("magic");
    const token = await createToken(user, "magic_link");

    const results = await Promise.all(
      Array.from({ length: CLAIM_CONCURRENCY }, () => consume(token, user.userId, "magic_link")),
    );

    const winners = results.filter((result) => result.status);
    expect(winners, `winners=${winners.length}/${CLAIM_CONCURRENCY}`).toHaveLength(1);
    expect(winners[0].message.length).toBeGreaterThan(0);

    const losers = results.filter((result) => !result.status);
    expect(losers).toHaveLength(CLAIM_CONCURRENCY - 1);
    const allowed = parallelLoserCodes();
    for (const loser of losers) {
      expect(loser.code, `unexpected loser outcome: ${JSON.stringify(loser)}`).toBeDefined();
      expect(allowed).toContain(loser.code);
    }

    const replay = await consume(token, user.userId, "magic_link");
    expect(replay.status).toBe(false);
    expect(parallelLoserCodes()).toContain(replay.code);
    expect(await isValidToken(token, user.userId, "magic_link")).toBe(false);
  }, 60_000);

  it(`allows exactly one of ${CLAIM_CONCURRENCY} parallel password_reset claims`, async () => {
    const user = await createUser("reset");
    const token = await createToken(user, "password_reset");

    const results = await Promise.all(
      Array.from({ length: CLAIM_CONCURRENCY }, () =>
        consume(token, user.userId, "password_reset"),
      ),
    );

    const winners = results.filter((result) => result.status);
    expect(winners, `winners=${winners.length}/${CLAIM_CONCURRENCY}`).toHaveLength(1);

    const losers = results.filter((result) => !result.status);
    expect(losers).toHaveLength(CLAIM_CONCURRENCY - 1);
    const allowed = parallelLoserCodes();
    for (const loser of losers) {
      expect(loser.code, `unexpected loser outcome: ${JSON.stringify(loser)}`).toBeDefined();
      expect(allowed).toContain(loser.code);
    }

    expect(await isValidToken(token, user.userId, "password_reset")).toBe(false);
  }, 60_000);

  it("rejects wrong-type claims in parallel and only the matching type can win", async () => {
    const user = await createUser("mixed");
    const token = await createToken(user, "password_reset");
    const types = Array.from({ length: CLAIM_CONCURRENCY }, (_, index) =>
      index % 2 === 0 ? "password_reset" : "access",
    );

    const attempts = await Promise.all(
      types.map(async (type) => ({ type, ...(await consume(token, user.userId, type)) })),
    );

    const winners = attempts.filter((attempt) => attempt.status);
    expect(winners, `winners=${winners.length}/${CLAIM_CONCURRENCY}`).toHaveLength(1);
    expect(winners[0].type).toBe("password_reset");

    const losers = attempts.filter((attempt) => !attempt.status);
    expect(losers).toHaveLength(CLAIM_CONCURRENCY - 1);
    const allowed = parallelLoserCodes();
    for (const loser of losers) {
      expect(loser.code, `unexpected loser outcome: ${JSON.stringify(loser)}`).toBeDefined();
      expect(allowed).toContain(loser.code);
    }

    expect(await isValidToken(token, user.userId, "password_reset")).toBe(false);
  }, 60_000);

  it("keeps magic_link and password_reset tokens isolated from an access claim", async () => {
    for (const type of ["magic_link", "password_reset"]) {
      const user = await createUser(`isolation-${type}`);
      const token = await createToken(user, type);

      const wrongType = await consume(token, user.userId, "access");
      expect(wrongType.status, `${type} token must not be redeemed as access`).toBe(false);
      expect(wrongType.code).toBe(filterMismatchCode());

      // The failed attempt must not spend the token.
      expect(await isValidToken(token, user.userId, type)).toBe(true);

      const correct = await consume(token, user.userId, type);
      expect(correct.status, `${type} token must still be redeemable by its own type`).toBe(true);
      expect(await isValidToken(token, user.userId, type)).toBe(false);
    }
  }, 60_000);

  it("keeps an access token isolated from magic_link and password_reset claims", async () => {
    const user = await createUser("access");
    const token = await createToken(user, "access");

    for (const wrongType of ["magic_link", "password_reset"]) {
      const wrong = await consume(token, user.userId, wrongType);
      expect(wrong.status, `access token must not be redeemed as ${wrongType}`).toBe(false);
      expect(wrong.code).toBe(filterMismatchCode());
    }

    expect(await isValidToken(token, user.userId, "access")).toBe(true);
    const correct = await consume(token, user.userId, "access");
    expect(correct.status).toBe(true);
    expect(await isValidToken(token, user.userId, "access")).toBe(false);
  }, 60_000);

  it("rejects a claim with the wrong user id and leaves the token intact", async () => {
    const owner = await createUser("owner");
    const intruder = await createUser("intruder");
    const token = await createToken(owner, "magic_link");

    const wrongUser = await consume(token, intruder.userId, "magic_link");
    expect(wrongUser.status).toBe(false);
    expect(wrongUser.code).toBe(filterMismatchCode());

    expect(await isValidToken(token, owner.userId, "magic_link")).toBe(true);
    const correct = await consume(token, owner.userId, "magic_link");
    expect(correct.status).toBe(true);
  }, 60_000);
});
