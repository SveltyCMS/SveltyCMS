/**
 * @file tests/integration/multi-node-redis-revocation.test.ts
 * @description Multi-node Redis revocation proof: two real preview servers share
 * one database and one Redis cache so cross-node session revocation (401) and
 * role-permission update propagation (403) are observed over real HTTP.
 *
 * The default integration run keeps USE_REDIS=false and skips this suite. The
 * dedicated Redis lane sets USE_REDIS=true (plus REDIS_HOST/REDIS_PORT or
 * REDIS_URL) so the real L2 cache + distributed revocation markers execute.
 * When USE_REDIS=true but Redis is unreachable, setup fails loudly instead of
 * passing through the in-memory fallback.
 *
 * ### Features:
 * - Spawns a second real preview server (node B) on an ephemeral port against
 *   the same DB and Redis as the orchestrator's node A
 * - Proves a session minted on node A is accepted by node B, then rejected with
 *   HTTP 401 after a credential reset on node A publishes `auth:revoke:user:<id>`
 * - Proves a live non-admin session on node B loses `collections:read` access
 *   (403) after node A updates the built-in editor role and publishes the shared
 *   permission epoch to Redis (within the documented 25s turbo-auth window)
 * - Asserts the distributed markers physically exist in Redis (not just a local)
 * - Restores the built-in editor role, deletes test Redis markers, stops node B,
 *   and runs `cleanupTestDatabase()` in `afterAll`
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RedisClientType } from "redis";
import {
  cleanupTestDatabase,
  getApiBaseUrl,
  loginAs,
  prepareAuthenticatedContext,
  safeFetch,
  testingAction,
  waitForServer,
} from "./helpers/server";
import {
  expectExactStatus,
  isJsonRecord,
  readJsonBody,
  type JsonRecord,
} from "./helpers/negative-assertions";
import {
  resolveIntegrationRedisConfig,
  stopChildProcessTree,
  waitForIntegrationHealth,
} from "../../scripts/runs/integration-harness.ts";

const USE_REDIS = process.env.USE_REDIS === "true";
const API_BASE = getApiBaseUrl();
const RUN_ID = Date.now().toString(36);

const REVOCATION_USER = {
  email: `multi-node-revocation-${RUN_ID}@example.test`,
  password: "MultiNodePass123!",
  rotatedPassword: "MultiNodeRotated456!",
  username: `mn_rev_${RUN_ID}`,
} as const;

const ROLE_USER = {
  email: `multi-node-role-${RUN_ID}@example.test`,
  password: "MultiNodePass789!",
  username: `mn_role_${RUN_ID}`,
} as const;

const EDITOR_ROLE_ID = "editor";
const COLLECTIONS_PATH = "/api/collections?raw=true";

/** Free ephemeral loopback port for node B (avoid the orchestrator's shard ports). */
function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address !== "object") {
        server.close();
        reject(new Error("Could not allocate a loopback port for node B"));
        return;
      }
      const port = address.port;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

async function sendJson(
  baseUrl: string,
  method: string,
  routePath: string,
  options: { cookie?: string; body?: unknown; cacheBust?: boolean } = {},
): Promise<Response> {
  const upper = method.toUpperCase();
  const separator = routePath.includes("?") ? "&" : "?";
  const url = `${baseUrl}${routePath}${
    upper === "GET" && options.cacheBust !== false ? `${separator}_=${Date.now()}` : ""
  }`;
  const headers: Record<string, string> = {
    Accept: "application/json",
    Origin: baseUrl,
    Referer: `${baseUrl}/`,
    "Cache-Control": "no-cache",
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  return safeFetch(url, {
    method: upper,
    headers,
    skipTestSecret: true,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

interface RolePayload {
  _id: string;
  name: string;
  description?: string;
  permissions: string[];
  isAdmin: boolean;
}

function toRolePayloads(records: unknown[]): RolePayload[] {
  const roles: RolePayload[] = [];
  for (const entry of records) {
    if (!isJsonRecord(entry)) continue;
    const id = String(entry._id ?? entry.id ?? "");
    const name = String(entry.name ?? id);
    if (!id || !name) continue;
    const permissions = Array.isArray(entry.permissions)
      ? entry.permissions.filter((perm): perm is string => typeof perm === "string")
      : [];
    roles.push({
      _id: id,
      name,
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      permissions,
      isAdmin: entry.isAdmin === true,
    });
  }
  return roles;
}

async function readAllRoles(): Promise<RolePayload[]> {
  // The testing bridge calls `cms.auth.getAllRoles` through the same SDK facade
  // the Access Management save path uses, so the payload shape is production-real.
  const response = (await testingAction("sdk-call", {
    method: "auth.getAllRoles",
    args: [{}],
  })) as JsonRecord;
  const inner = isJsonRecord(response.data) ? response.data : response;
  const rolesRaw = Array.isArray(inner.data) ? inner.data : [];
  return toRolePayloads(rolesRaw);
}

describe.skipIf(!USE_REDIS)("multi-node Redis revocation (USE_REDIS=true)", () => {
  const redisConfig = resolveIntegrationRedisConfig(process.env);
  // CacheService's L2 connects to `redis://${REDIS_HOST}:${REDIS_PORT}` (default DB 0),
  // not REDIS_URL — the marker assertions MUST inspect the same DB the app writes.
  const cacheRedisUrl = (() => {
    const auth = redisConfig.password ? `:${encodeURIComponent(redisConfig.password)}@` : "";
    return `redis://${auth}${redisConfig.host}:${redisConfig.port}`;
  })();

  let redisClient: RedisClientType | null = null;
  let adminCookie = "";
  let adminTenantId = "global";
  let nodeB: ChildProcess | null = null;
  let nodeBUrl = "";
  const nodeBLog: string[] = [];

  let revocationUserId = "";
  let revocationCookie = "";
  let roleUserId = "";
  let roleCookie = "";
  let originalRoles: RolePayload[] = [];
  let roleMutated = false;
  const markerKeysToDelete = new Set<string>();

  const pushNodeBLog = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString();
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      nodeBLog.push(line);
      if (nodeBLog.length > 200) nodeBLog.shift();
    }
  };

  async function startNodeB(): Promise<void> {
    const port = await allocateFreePort();
    nodeBUrl = `http://127.0.0.1:${port}`;
    const entryPoint = join(process.cwd(), "build", "index.js");
    const child = spawn("node", [entryPoint], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        ORIGIN: nodeBUrl,
        API_BASE_URL: nodeBUrl,
        HOST_PROD: nodeBUrl,
        NODE_ENV: process.env.NODE_ENV || "test",
      },
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
    });
    nodeB = child;
    child.stdout?.on("data", pushNodeBLog);
    child.stderr?.on("data", pushNodeBLog);

    try {
      await Promise.race([
        waitForIntegrationHealth(nodeBUrl, {
          testApiSecret: process.env.TEST_API_SECRET || "SVELTYCMS_TEST_SECRET_2026",
          logPrefix: "[node-b] ",
          maxAttempts: 90,
        }),
        new Promise<never>((_, reject) => {
          child.once("exit", (code) =>
            reject(
              new Error(
                `Node B exited with code ${code} before becoming healthy:\n${nodeBLog
                  .slice(-25)
                  .join("\n")}`,
              ),
            ),
          );
        }),
      ]);
    } catch (err) {
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}\n── node B log tail ──\n${nodeBLog
          .slice(-40)
          .join("\n")}`,
      );
    }
  }

  async function waitForNodeStatus(
    routePath: string,
    cookie: string,
    expectedStatus: number,
    timeoutMs: number,
    label: string,
  ): Promise<Response> {
    const deadline = Date.now() + timeoutMs;
    let lastStatus = 0;
    let lastBody: JsonRecord = {};
    while (Date.now() < deadline) {
      const res = await sendJson(nodeBUrl, "GET", routePath, { cookie });
      if (res.status === expectedStatus) return res;
      lastStatus = res.status;
      lastBody = await readJsonBody(res);
      await sleep(1_000);
    }
    throw new Error(
      `${label}: expected HTTP ${expectedStatus} from node B within ${timeoutMs}ms, last=${lastStatus} body=${JSON.stringify(lastBody).slice(0, 400)}`,
    );
  }

  function markerKeyCandidates(userId: string): string[] {
    const namespaces = Array.from(new Set([adminTenantId, "global", "default"])).filter(Boolean);
    return namespaces.map((ns) => `tenant:${ns}:auth:revoke:user:${userId}`);
  }

  async function waitForRevocationMarker(userId: string): Promise<string> {
    const keys = markerKeyCandidates(userId);
    for (const key of keys) markerKeysToDelete.add(key);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (redisClient) {
        for (const key of keys) {
          const value = await redisClient.get(key);
          if (value !== null && Number(value) > 0) return key;
        }
      }
      await sleep(200);
    }
    throw new Error(
      `Distributed revocation marker for user ${userId} not found in Redis (checked: ${keys.join(", ")})`,
    );
  }

  beforeAll(async () => {
    if (!USE_REDIS) return;

    // Fail loudly when the lane asked for Redis but the endpoint is unreachable.
    const { createClient } = await import("redis");
    const probe = createClient({
      url: cacheRedisUrl,
      socket: { connectTimeout: 2_000, reconnectStrategy: false },
    } as unknown as Parameters<typeof createClient>[0]);
    probe.on("error", () => {});
    try {
      await probe.connect();
      await probe.ping();
    } catch (err) {
      throw new Error(
        `USE_REDIS=true but Redis is unreachable at ${redisConfig.host}:${redisConfig.port}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    redisClient = probe as unknown as RedisClientType;

    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    expect(adminCookie.length, "admin session cookie").toBeGreaterThan(0);

    const adminAuth = await sendJson(API_BASE, "GET", "/api/auth", { cookie: adminCookie });
    const adminBody = await expectExactStatus(adminAuth, 200, "GET /api/auth (node A admin)");
    const adminUser = isJsonRecord(adminBody.data) ? adminBody.data : adminBody;
    if (typeof adminUser.tenantId === "string" && adminUser.tenantId.trim().length > 0) {
      adminTenantId = adminUser.tenantId.trim();
    }

    const preparedRevocation = (await testingAction("prepare-test-user", {
      email: REVOCATION_USER.email,
      password: REVOCATION_USER.password,
      username: REVOCATION_USER.username,
      role: EDITOR_ROLE_ID,
    })) as JsonRecord;
    expect(preparedRevocation.success, "prepare revocation test user").toBe(true);
    const revocationUserRecord = isJsonRecord(preparedRevocation.user)
      ? preparedRevocation.user
      : {};
    revocationUserId = String(revocationUserRecord._id ?? "");
    expect(revocationUserId.length, "revocation test user id").toBeGreaterThan(0);

    const preparedRole = (await testingAction("prepare-test-user", {
      email: ROLE_USER.email,
      password: ROLE_USER.password,
      username: ROLE_USER.username,
      role: EDITOR_ROLE_ID,
    })) as JsonRecord;
    expect(preparedRole.success, "prepare role-update test user").toBe(true);
    const roleUserRecord = isJsonRecord(preparedRole.user) ? preparedRole.user : {};
    roleUserId = String(roleUserRecord._id ?? "");
    expect(roleUserId.length, "role-update test user id").toBeGreaterThan(0);

    const revocationLogin = await loginAs(REVOCATION_USER.email, REVOCATION_USER.password);
    expect(revocationLogin.status, "revocation user login").toBe(200);
    expect(revocationLogin.cookie.length, "revocation user cookie").toBeGreaterThan(0);
    revocationCookie = revocationLogin.cookie;

    const roleLogin = await loginAs(ROLE_USER.email, ROLE_USER.password);
    expect(roleLogin.status, "role user login").toBe(200);
    expect(roleLogin.cookie.length, "role user cookie").toBeGreaterThan(0);
    roleCookie = roleLogin.cookie;

    originalRoles = await readAllRoles();
    expect(
      originalRoles.some((role) => role._id === EDITOR_ROLE_ID),
      `role catalog must include ${EDITOR_ROLE_ID}`,
    ).toBe(true);

    // Bring up the second real preview server against the same DB + Redis.
    await startNodeB();

    // Shared DB + secrets sanity: the admin session minted on node A resolves on node B.
    const nodeBAdmin = await sendJson(nodeBUrl, "GET", "/api/auth", { cookie: adminCookie });
    await expectExactStatus(nodeBAdmin, 200, "GET /api/auth (node B, shared session)");
  }, 240_000);

  afterAll(async () => {
    if (!USE_REDIS) return;
    try {
      if (roleMutated && originalRoles.length > 0 && adminCookie) {
        const restoreRes = await sendJson(API_BASE, "POST", "/api/user/update-roles", {
          cookie: adminCookie,
          body: originalRoles,
        });
        if (restoreRes.status !== 200) {
          console.warn(`[multi-node] role restore answered ${restoreRes.status}`);
        }
      }
    } catch (err) {
      console.warn("[multi-node] role restore failed:", err);
    }
    try {
      await stopChildProcessTree(nodeB, { label: "node-b preview", graceMs: 800 });
    } catch (err) {
      console.warn("[multi-node] node B stop failed:", err);
    }
    nodeB = null;
    try {
      if (redisClient) {
        for (const key of markerKeysToDelete) {
          await redisClient.del(key);
        }
        if (redisClient.isOpen) await redisClient.disconnect();
      }
    } catch (err) {
      console.warn("[multi-node] Redis cleanup warning:", err);
    }
    redisClient = null;
    await cleanupTestDatabase();
  });

  it("rejects a node-A session with 401 on node B after a credential reset publishes the revocation marker", async () => {
    // Node B serves the session before the revocation (and warms its auth caches).
    const baseline = await sendJson(nodeBUrl, "GET", COLLECTIONS_PATH, {
      cookie: revocationCookie,
    });
    await expectExactStatus(baseline, 200, "node B baseline with node-A editor session");

    // Admin resets the target user's password on node A -> invalidateAllUserSessions
    // publishes the distributed user revocation marker into Redis.
    const resetRes = await sendJson(API_BASE, "POST", "/api/user/update-user-attributes", {
      cookie: adminCookie,
      body: {
        user_id: revocationUserId,
        newUserData: { password: REVOCATION_USER.rotatedPassword },
      },
    });
    const resetBody = await expectExactStatus(
      resetRes,
      200,
      "node A admin password reset for revocation target",
    );
    expect(resetBody.success).toBe(true);

    const markerKey = await waitForRevocationMarker(revocationUserId);
    expect(
      redisClient,
      "Redis client must be connected while asserting the distributed marker",
    ).not.toBeNull();
    const storedEpoch = Number(await (redisClient as RedisClientType).get(markerKey));
    expect(storedEpoch, `revocation epoch stored at ${markerKey}`).toBeGreaterThan(0);

    // Node B must observe the shared marker (5s memo window) and reject with 401.
    const revoked = await waitForNodeStatus(
      COLLECTIONS_PATH,
      revocationCookie,
      401,
      25_000,
      "node B revoked session",
    );
    const revokedBody = await readJsonBody(revoked);
    expect(revokedBody.success, "revoked session envelope").toBe(false);
    expect(String(revokedBody.code ?? "")).toBe("UNAUTHORIZED");

    // The rotated password still authenticates with a fresh session on node B.
    const rotatedLogin = await loginAs(REVOCATION_USER.email, REVOCATION_USER.rotatedPassword);
    expect(rotatedLogin.status, "login with rotated password").toBe(200);
    const rotatedProbe = await sendJson(nodeBUrl, "GET", COLLECTIONS_PATH, {
      cookie: rotatedLogin.cookie,
    });
    await expectExactStatus(rotatedProbe, 200, "node B accepts the freshly rotated credential");
  }, 90_000);

  it("returns 403 on node B after node A removes collections:read from the editor role", async () => {
    // Baseline: the editor session on node B can list collections (200) and warms
    // node B's 25s turbo-auth context with the pre-change permission mask.
    const baseline = await sendJson(nodeBUrl, "GET", COLLECTIONS_PATH, { cookie: roleCookie });
    await expectExactStatus(baseline, 200, "node B baseline collections:read (editor)");

    const roles = await readAllRoles();
    const editorRole = roles.find((role) => role._id === EDITOR_ROLE_ID);
    expect(editorRole, `editor role present before mutation`).toBeDefined();
    expect(
      editorRole?.permissions.includes("collections:read"),
      "editor role must carry collections:read before the mutation",
    ).toBe(true);

    const updatedRoles = roles.map((role) =>
      role._id === EDITOR_ROLE_ID
        ? {
            ...role,
            permissions: role.permissions.filter(
              (perm) => perm !== "collections:read" && perm !== "collection:read",
            ),
          }
        : role,
    );

    // Real Access Management save path on node A: adapter updateRole publishes the
    // shared permission epoch to Redis (auth:perm:epoch) and invalidates caches.
    const updateRes = await sendJson(API_BASE, "POST", "/api/user/update-roles", {
      cookie: adminCookie,
      body: updatedRoles,
    });
    const updateBody = await expectExactStatus(
      updateRes,
      200,
      "node A POST /api/user/update-roles (remove collections:read)",
    );
    expect(updateBody.success).toBe(true);
    roleMutated = true;

    // The permission epoch marker must be physically present in Redis.
    const epochDeadline = Date.now() + 8_000;
    let redisEpoch = 0;
    while (Date.now() < epochDeadline) {
      const raw = redisClient ? await redisClient.get("tenant:default:auth:perm:epoch") : null;
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        redisEpoch = parsed;
        break;
      }
      await sleep(200);
    }
    expect(
      redisEpoch,
      "shared permission epoch in Redis (tenant:default:auth:perm:epoch)",
    ).toBeGreaterThan(0);

    // Within the documented 25s turbo-auth TTL (plus the 5s epoch memo), node B
    // re-resolves the session's mask from the shared epoch and denies the grant.
    const denied = await waitForNodeStatus(
      COLLECTIONS_PATH,
      roleCookie,
      403,
      45_000,
      "node B role-update propagation",
    );
    const deniedBody = await readJsonBody(denied);
    expect(deniedBody.success, "role-update denial envelope").toBe(false);
    expect(String(deniedBody.code ?? "")).toBe("FORBIDDEN");
  }, 120_000);
});
