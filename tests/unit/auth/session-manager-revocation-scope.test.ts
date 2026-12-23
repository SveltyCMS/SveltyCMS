/**
 * @file tests/unit/auth/session-manager-revocation-scope.test.ts
 * @description The session store must honour the SAME three revocation scopes as
 * the request hook.
 *
 * Regression: `session-manager.ts` re-implemented the distributed predicate with
 * tenant + global markers only. A user-scope revoke (`auth:revoke:user:<id>`)
 * published by another worker was therefore ignored by a warm session that node
 * held, so "log out everywhere" could silently miss live sessions.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseId, User } from "@src/databases/db-interface";
import { dateToISODateString } from "@utils/date";
import { createSessionManager } from "@src/databases/auth/session-manager";
import { resetRevocationEpochs } from "@src/databases/auth/revocation-epoch";
import { createAuthTestUser } from "./utils/auth-test-utils";

const cache = vi.hoisted(() => {
  const store = new Map<string, { value: unknown; ttl: number }>();
  const key = (name: string, tenantId?: string | null) => `${tenantId ?? "default"}:${name}`;
  return {
    store,
    get: vi.fn(
      async (name: string, tenantId?: string | null) =>
        store.get(key(name, tenantId))?.value ?? null,
    ),
    set: vi.fn(async (name: string, value: unknown, ttl: number, tenantId?: string | null) => {
      store.set(key(name, tenantId), { value, ttl });
    }),
    remove: vi.fn(async (name: string, tenantId?: string | null) => {
      store.delete(key(name, tenantId));
    }),
  };
});

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    get: cache.get,
    getSync: vi.fn(() => null),
    set: cache.set,
    delete: cache.remove,
  },
}));

type SessionStore = ReturnType<typeof createSessionManager>;

/**
 * The distributed-read memo is module-local (no reset seam); advancing fake
 * `Date` past its 5s window resets the lookup deterministically without a fresh
 * module graph. Fake `Date` only (no timers).
 */
const clock = vi.hoisted(() => ({ now: 0 }));
const MEMO_WINDOW_MS = 6_000;

function advanceMemoWindow(): void {
  clock.now += MEMO_WINDOW_MS;
  vi.setSystemTime(clock.now);
}

const TENANT = "tenant-alpha" as DatabaseId;
const SESSION_ID = "session-1" as DatabaseId;
const ISSUED_AT_MS = Date.now() - 60_000;

function makeUser(id: string): User {
  return createAuthTestUser({
    _id: id as DatabaseId,
    email: `${id}@example.com`,
    tenantId: TENANT,
    role: "editor",
    isAdmin: false,
    permissions: ["media:read"],
  });
}

/** Writes the marker a different worker's `publishUserRevocation` would leave. */
function writeMarker(scope: "user" | "tenant", id: string, tenantId: string | null, epoch: number) {
  const key = scope === "user" ? `auth:revoke:user:${id}` : `auth:revoke:tenant:${id}`;
  cache.store.set(`${tenantId ?? "default"}:${key}`, { value: epoch, ttl: 30 * 24 * 60 * 60 });
}

async function seedSession(manager: SessionStore, userId = "user-1") {
  const expiration = dateToISODateString(new Date(Date.now() + 60 * 60 * 1000));
  await manager.set(SESSION_ID, makeUser(userId), expiration, {
    issuedAtMs: ISSUED_AT_MS,
  });
}

beforeAll(() => {
  clock.now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock.now);
});

afterAll(() => {
  vi.useRealTimers();
  resetRevocationEpochs();
});

describe("session store distributed revocation scopes", () => {
  let manager: SessionStore;

  beforeEach(() => {
    cache.store.clear();
    vi.clearAllMocks();
    // The distributed-read memo must not carry a previous test's positive marker
    // into the next one; expire it and reset the in-process epochs.
    advanceMemoWindow();
    resetRevocationEpochs();
    manager = createSessionManager();
  });

  it("revokes a session on a user-scope marker published by another worker", async () => {
    await seedSession(manager);
    writeMarker("user", "user-1", TENANT, Date.now());

    // In-process epochs are empty in this graph; only the distributed read can
    // reject the session.
    await expect(manager.get(SESSION_ID)).resolves.toBeNull();
  });

  it("revokes the full session snapshot on a user-scope marker", async () => {
    await seedSession(manager);
    writeMarker("user", "user-1", TENANT, Date.now());

    const data = await manager.getSessionData?.(SESSION_ID);
    expect(data ?? null).toBeNull();
  });

  it("leaves other users' sessions alone", async () => {
    await seedSession(manager, "user-1");
    writeMarker("user", "user-2", TENANT, Date.now());

    await expect(manager.get(SESSION_ID)).resolves.not.toBeNull();
  });

  it("does not honour a user marker written in the wrong namespace", async () => {
    // This is why the publisher must carry the tenant: readers resolve the
    // marker inside the session's tenant namespace, not the default one.
    await seedSession(manager);
    writeMarker("user", "user-1", null, Date.now());

    await expect(manager.get(SESSION_ID)).resolves.not.toBeNull();

    // ONE namespace rule: a tenant session never also probes the default
    // namespace as a fallback.
    const defaultReads = cache.get.mock.calls.filter(
      ([name, tenantArg]) =>
        String(name).startsWith("auth:revoke:user:") &&
        (tenantArg === null || tenantArg === undefined),
    );
    expect(defaultReads).toEqual([]);
  });

  it("still honours tenant-scope markers", async () => {
    await seedSession(manager);
    writeMarker("tenant", TENANT, TENANT, Date.now());

    await expect(manager.get(SESSION_ID)).resolves.toBeNull();
  });
});
