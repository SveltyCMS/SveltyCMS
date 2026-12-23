/**
 * @file tests/unit/databases/single-use-token-claim.test.ts
 * @description Real SQLite adapter concurrency and type isolation for single-use auth tokens.
 *
 * Exercises the relational `consumeToken` claim path on a real in-memory SQLite
 * adapter — no `@src/databases/db` mock — pinning the invariants the mocked unit
 * coverage cannot: parallel claims resolve to exactly one winner, and a
 * wrong-type or wrong-user claim never succeeds and never spends the token.
 *
 * The 4-engine integration equivalent lives in
 * tests/integration/auth/single-use-token-claim.test.ts.
 *
 * Features:
 * - 8 parallel magic_link / password_reset claims → exactly one winner
 * - type isolation both directions (magic_link/password_reset ↔ access)
 * - wrong-user claim leaves the token redeemable by its owner
 * - empty/blank type still fails closed through the real adapter
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseId, DatabaseResult, ISODateString } from "@src/databases/db-interface";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { generateUUID } from "@utils/native-utils";

const CLAIM_CONCURRENCY = 8;
const TOKEN_TTL_MS = 10 * 60_000;

type ConsumeEnvelope = { status: boolean; message: string; code?: string };

interface TestUser {
  userId: DatabaseId;
  email: string;
}

let adapter: SQLiteAdapter;

function suffix(): string {
  return generateUUID().slice(0, 12);
}

function futureIso(offsetMs = TOKEN_TTL_MS): ISODateString {
  return new Date(Date.now() + offsetMs).toISOString() as ISODateString;
}

async function createUser(label: string): Promise<TestUser> {
  const marker = suffix();
  const email = `unit-token-claim-${label}-${marker}@example.test`;
  const result = await adapter.auth.createUser({
    _id: generateUUID() as DatabaseId,
    email,
    username: `unit_claim_${label}_${marker.slice(0, 8)}`,
    role: "user",
    tenantId: null,
  });
  if (!result.success) throw new Error(`createUser failed: ${result.message}`);
  return { userId: result.data._id, email: result.data.email ?? email };
}

async function createToken(user: TestUser, type: string): Promise<string> {
  const result = await adapter.auth.createToken({
    user_id: user.userId,
    email: user.email,
    expires: futureIso(),
    type,
    tenantId: null,
  });
  if (!result.success) throw new Error(`createToken failed: ${result.message}`);
  return result.data;
}

function normalizeConsume(result: DatabaseResult<ConsumeEnvelope>): ConsumeEnvelope {
  if (!result.success) {
    return { status: false, message: result.message, code: result.error.code };
  }
  const data = result.data as Partial<ConsumeEnvelope> | undefined;
  if (data && typeof data.status === "boolean") {
    return { status: data.status, message: data.message ?? "", code: data.code };
  }
  return { status: false, message: "Unexpected adapter envelope" };
}

async function consume(
  token: string,
  userId: DatabaseId | undefined,
  type: string,
): Promise<ConsumeEnvelope> {
  return normalizeConsume(await adapter.auth.consumeToken(token, userId, type));
}

async function isValidToken(token: string, userId: DatabaseId, type: string): Promise<boolean> {
  const result = await adapter.auth.validateToken(token, userId, type);
  if (!result.success) return false;
  return result.data.success === true;
}

beforeAll(async () => {
  adapter = new SQLiteAdapter();
  const connection = await adapter.connect(":memory:");
  expect(connection.success).toBe(true);
  await (adapter as unknown as { provision: () => Promise<void> }).provision();
});

afterAll(async () => {
  if (adapter?.isConnected()) await adapter.disconnect();
});

describe("SQLite consumeToken — real adapter claim invariants", () => {
  it(`allows exactly one of ${CLAIM_CONCURRENCY} parallel claims`, async () => {
    const user = await createUser("parallel");
    const token = await createToken(user, "magic_link");

    const results = await Promise.all(
      Array.from({ length: CLAIM_CONCURRENCY }, () => consume(token, user.userId, "magic_link")),
    );

    const winners = results.filter((result) => result.status);
    const losers = results.filter((result) => !result.status);

    expect(winners, `winners=${winners.length}/${CLAIM_CONCURRENCY}`).toHaveLength(1);
    expect(losers).toHaveLength(CLAIM_CONCURRENCY - 1);
    for (const loser of losers) {
      expect(["TOKEN_ALREADY_CONSUMED", "TOKEN_CLAIM_FAILED"]).toContain(loser.code);
    }
    expect(await isValidToken(token, user.userId, "magic_link")).toBe(false);
  });

  it("keeps type isolation in both directions without spending the token on mismatch", async () => {
    const user = await createUser("types");

    for (const type of ["magic_link", "password_reset"]) {
      const token = await createToken(user, type);
      const wrongType = await consume(token, user.userId, "access");
      expect(wrongType.status).toBe(false);
      expect(wrongType.code).toBe("TOKEN_CLAIM_FAILED");
      expect(await isValidToken(token, user.userId, type)).toBe(true);

      const correct = await consume(token, user.userId, type);
      expect(correct.status).toBe(true);
      expect(await isValidToken(token, user.userId, type)).toBe(false);
    }

    const accessToken = await createToken(user, "access");
    const wrongMagic = await consume(accessToken, user.userId, "magic_link");
    expect(wrongMagic.status).toBe(false);
    expect(wrongMagic.code).toBe("TOKEN_CLAIM_FAILED");
    expect(await isValidToken(accessToken, user.userId, "access")).toBe(true);

    const correctAccess = await consume(accessToken, user.userId, "access");
    expect(correctAccess.status).toBe(true);
  });

  it("rejects a claim with the wrong user id and leaves the token intact", async () => {
    const owner = await createUser("owner");
    const intruder = await createUser("intruder");
    const token = await createToken(owner, "password_reset");

    const wrongUser = await consume(token, intruder.userId, "password_reset");
    expect(wrongUser.status).toBe(false);
    expect(wrongUser.code).toBe("TOKEN_CLAIM_FAILED");
    expect(await isValidToken(token, owner.userId, "password_reset")).toBe(true);

    const correct = await consume(token, owner.userId, "password_reset");
    expect(correct.status).toBe(true);
  });

  it("fails closed for an empty type without spending the token", async () => {
    const user = await createUser("blank-type");
    const token = await createToken(user, "magic_link");

    const blank = await consume(token, user.userId, "   ");
    expect(blank.status).toBe(false);
    expect(blank.code).toBe("TOKEN_TYPE_REQUIRED");
    expect(await isValidToken(token, user.userId, "magic_link")).toBe(true);

    const correct = await consume(token, user.userId, "magic_link");
    expect(correct.status).toBe(true);
  });
});
