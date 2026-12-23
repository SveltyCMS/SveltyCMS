/**
 * @file tests/e2e/helpers/api.ts
 * @description Consolidated API/seed helpers for E2E tests.
 *
 * All helpers call /api/testing which delegates to the real server logic.
 * No duplicate seed logic — just thin HTTP wrappers.
 */
import { expect, type APIRequestContext, type Cookie, type Page } from "@playwright/test";
import { CONSENT_VALUE } from "./cookie-consent";
import { TEST_PASSWORD, USERS } from "../../harness/fixtures";

/**
 * Worker-scoped valid admin cookies so tests do not repeat POST /api/testing login
 * against stale static storageState files after an earlier test resets the DB.
 */
let cachedAdminCookies: Cookie[] | null = null;

export function clearCachedAdminSession(): void {
  cachedAdminCookies = null;
}

export async function saveCachedAdminSession(page: Page): Promise<void> {
  try {
    const cookies = await page.context().cookies();
    if (cookies.some((c) => SESSION_COOKIE_RE.test(c.name))) {
      cachedAdminCookies = cookies;
    }
  } catch {
    /* ignore closed context */
  }
}

export async function tryRestoreCachedAdminSession(page: Page): Promise<boolean> {
  if (!cachedAdminCookies || cachedAdminCookies.length === 0) return false;
  try {
    const existing = await page.context().cookies();
    const cachedSid = cachedAdminCookies.find((c) => SESSION_COOKIE_RE.test(c.name))?.value;
    const currentSid = existing.find((c) => SESSION_COOKIE_RE.test(c.name))?.value;
    if (cachedSid && currentSid === cachedSid) {
      return false;
    }
    await page.context().addCookies(cachedAdminCookies);
    if (await sessionLooksValid(page)) {
      await primeCsrfHeaders(page);
      return true;
    }
    cachedAdminCookies = null;
  } catch {
    cachedAdminCookies = null;
  }
  return false;
}

// ── Shared constants ───────────────────────────────────────────────────

export const TEST_API_SECRET =
  process.env.TEST_API_SECRET ||
  (globalThis as any).process?.env?.TEST_API_SECRET ||
  "SVELTYCMS_TEST_SECRET_2026";

export const TEST_API_HEADERS: Record<string, string> = {
  "x-test-mode": "true",
  "x-test-secret": TEST_API_SECRET,
  "x-test-worker-index": process.env.TEST_WORKER_INDEX || "0",
};

// ── Low-level /api/testing caller ──────────────────────────────────────

type Requestish = Pick<Page, "request"> | { request: APIRequestContext };

async function postTesting(page: Requestish, data: Record<string, unknown>) {
  const response = await page.request.post("/api/testing", {
    headers: TEST_API_HEADERS,
    data,
  });
  const text = await response.text();
  let body: any = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { message: text };
  }
  if (!response.ok()) {
    throw new Error(
      `POST /api/testing action=${data.action} failed: ${response.status()} ${text.slice(0, 400)}`,
    );
  }
  if (body.success === false) {
    throw new Error(
      `POST /api/testing action=${data.action} unsuccessful: ${body.message || body.code || text.slice(0, 300)}`,
    );
  }
  return body;
}

// ── Database reset/seed ────────────────────────────────────────────────

const ADMIN_CREDENTIALS = { email: "admin@example.com", password: "Password123!" };

/**
 * Poll the health endpoint until the post-reset adapter re-connects. The reset
 * action replaces the database adapter (dbInitPromise resets to IDLE → READY),
 * and an immediate seed can race that re-init — the seeded user then lands in
 * a DB instance the login page isn't seeing (login form never appears).
 * `x-refresh` bypasses the 10s health memo so we observe the CURRENT state.
 */
async function waitForDatabaseReady(page: Page, timeoutMs = 20_000): Promise<void> {
  let lastError: unknown = null;
  try {
    await expect
      .poll(
        async () => {
          try {
            const res = await page.request.get("/api/system/health?verbose=true", {
              headers: { ...TEST_API_HEADERS, "x-refresh": "true" },
            });
            const body = await res.json().catch(() => null);
            if (res.ok() && body?.database === "connected") return true;
            if (res.ok() && body?.data?.database === "connected") return true;
            // Diagnostics need the test secret; when the payload is the minimal
            // liveness shape, a strict healthy + ready:true is the same predicate.
            if (res.ok() && body?.status === "healthy" && body?.ready === true) return true;
          } catch (err) {
            lastError = err;
          }
          return false;
        },
        {
          timeout: timeoutMs,
          intervals: [250],
          message: "Database not ready after reset",
        },
      )
      .toBe(true);
  } catch (err) {
    throw new Error(
      `Database not ready after reset: ${lastError instanceof Error ? lastError.message : String(lastError ?? "timeout")}`,
      { cause: err },
    );
  }
}

export async function resetAndSeedDatabase(page: Page) {
  clearCachedAdminSession();
  await page.context().clearCookies();
  const reset = await page.request.post("/api/testing", {
    headers: TEST_API_HEADERS,
    data: { action: "reset" },
  });
  if (!reset.ok()) throw new Error(`reset failed: ${reset.status()}`);

  await waitForDatabaseReady(page);

  const seed = await page.request.post("/api/testing", {
    headers: TEST_API_HEADERS,
    data: {
      action: "seed",
      email: ADMIN_CREDENTIALS.email,
      password: ADMIN_CREDENTIALS.password,
      createSession: true,
    },
  });
  if (!seed.ok()) throw new Error(`seed failed: ${seed.status()}`);
  await applySessionCookie(page, seed);

  // `applySessionCookie` used to be called with `.catch(() => false)`, so a rejected
  // application left the context anonymous. The spec then failed on a redirect to
  // /login or an empty table, passed on retry, and was reported as a UI flake — two
  // specs in CI did exactly this. Verify the session is actually usable and repair it
  // once, so a broken seed fails here, loudly, instead of in an unrelated assertion.
  if (!(await hasUsableSession(page))) {
    const retry = await page.request.post("/api/testing", {
      headers: TEST_API_HEADERS,
      data: {
        action: "seed",
        email: ADMIN_CREDENTIALS.email,
        password: ADMIN_CREDENTIALS.password,
        createSession: true,
      },
    });
    if (!retry.ok()) throw new Error(`seed retry failed: ${retry.status()}`);
    await applySessionCookie(page, retry);
    if (!(await hasUsableSession(page))) {
      throw new Error("resetAndSeedDatabase: no usable admin session after two attempts");
    }
  }
  await saveCachedAdminSession(page);
}

/** True when the context carries a session the API accepts. */
async function hasUsableSession(page: Page): Promise<boolean> {
  const res = await page.request.get("/api/user?page=1&limit=1");
  return res.ok();
}

// ── Session management ─────────────────────────────────────────────────

/** Matches the auth session cookie names (host/secure prefixes included). */
export const SESSION_COOKIE_RE = /auth_sessions|__Host-auth_sessions|__Secure-auth_sessions/i;

/** CSRF cookie names accepted by the server (production uses the __Host- prefix). */
const CSRF_COOKIE_NAMES = new Set(["csrf_token", "__Host-csrf_token", "__Secure-csrf_token"]);

/** Read the current CSRF token from the browser context (null when not set yet). */
export async function csrfToken(page: Page): Promise<string | null> {
  try {
    const cookies = await page.context().cookies();
    const cookie = cookies.find((c) => CSRF_COOKIE_NAMES.has(c.name));
    return cookie ? decodeURIComponent(cookie.value) : null;
  } catch {
    return null;
  }
}

/**
 * Attach the CSRF token to every request the context makes.
 *
 * `setExtraHTTPHeaders` replaces the context-level headers, so include the
 * testing headers (test mode/secret/worker) that playwright.config.ts set.
 * Per-request headers still win, which keeps the `x-test-security` RBAC probes
 * (empty secret) working.
 *
 * `requireRealAuth` adds `x-test-security: true`, which is the server's
 * documented opt-out from the `x-test-secret` authorization bypass
 * (`locals.__testBypass`). Any spec that asserts RBAC must set it: with the
 * bare harness secret the fail-closed endpoint permission gate is skipped and
 * every assertion runs against an always-authorized server.
 */
export async function primeCsrfHeaders(
  page: Page,
  options: { requireRealAuth?: boolean } = {},
): Promise<void> {
  const token = await csrfToken(page);
  if (!token) return;
  const origin =
    process.env.PLAYWRIGHT_TEST_BASE_URL || process.env.ORIGIN || "http://127.0.0.1:4173";
  await page.context().setExtraHTTPHeaders({
    ...TEST_API_HEADERS,
    ...(options.requireRealAuth ? { "x-test-security": "true" } : {}),
    "X-CSRF-Token": token,
    Origin: origin,
  });
}

function parseSetCookieHeader(header: string): Array<{ name: string; value: string }> {
  if (!header) return [];
  const parts = header.split(/,(?=\s*[^;,]+=[^;,])/);
  const out: Array<{ name: string; value: string }> = [];
  for (const part of parts) {
    const nv = part.split(";")[0]?.trim() ?? "";
    const eq = nv.indexOf("=");
    if (eq <= 0) continue;
    let name = nv.slice(0, eq).trim();
    let value = nv.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (name && value) out.push({ name, value });
  }
  return out;
}

export async function applySessionCookie(
  page: Page,
  response: {
    headers(): Record<string, string>;
    headersArray?: () => Array<{ name: string; value: string }>;
    url(): string;
  },
  hostname = "127.0.0.1",
): Promise<boolean> {
  try {
    let pairs: Array<{ name: string; value: string }> = [];
    if (typeof response.headersArray === "function") {
      for (const h of response.headersArray()) {
        if (h.name.toLowerCase() === "set-cookie") pairs.push(...parseSetCookieHeader(h.value));
      }
    }
    if (pairs.length === 0) pairs = parseSetCookieHeader(response.headers()["set-cookie"] ?? "");
    let sessionPairs = pairs.filter((p) => SESSION_COOKIE_RE.test(p.name));
    if (sessionPairs.length === 0) {
      const sid = response.headers()["x-test-session-id"];
      if (sid) sessionPairs = [{ name: "auth_sessions", value: sid }];
    }
    // Keep every cookie the login response set — not just the session. The CSRF
    // token lives in its own cookie; dropping it here made every subsequent
    // `page.request` POST/DELETE fail with 403 until a full page load re-set it
    // (media folder RBAC was the visible symptom).
    const toApply = pairs.length > 0 ? pairs : sessionPairs;
    if (toApply.length === 0) return false;
    let hostPort = hostname;
    try {
      const u = new URL(response.url());
      hostPort = u.host || u.hostname || hostPort;
    } catch {
      /* */
    }
    const domainOnly = hostPort.replace(/^\[|\]$/g, "").split(":")[0] || "127.0.0.1";
    let anyOk = false;
    for (const { name, value } of toApply) {
      const isHost = name.startsWith("__Host-");
      const secure = isHost || name.startsWith("__Secure-");
      // Only the session cookie is httpOnly. CSRF/theme/lang must stay readable
      // by client JS (`document.cookie`), or hydrated mutations cannot attach
      // the X-CSRF-Token header even though the cookie exists.
      const httpOnly = SESSION_COOKIE_RE.test(name);
      try {
        await page.context().addCookies([
          {
            name,
            value: decodeURIComponent(value),
            url: `${secure ? "https" : "http"}://${hostPort}`,
            httpOnly,
            sameSite: "Lax",
            secure,
          },
        ]);
        anyOk = true;
      } catch {
        if (isHost) continue;
        try {
          await page.context().addCookies([
            {
              name,
              value: decodeURIComponent(value),
              domain: domainOnly,
              path: "/",
              httpOnly,
              sameSite: "Lax",
              secure,
            },
          ]);
          anyOk = true;
        } catch {
          /* skip */
        }
      }
    }
    if (anyOk) await primeCsrfHeaders(page);
    return anyOk;
  } catch {
    return false;
  }
}

/**
 * Cheap API-level session probe: GET /api/user with the context's cookies.
 * No page navigation — used by `ensureAuthenticated` and `loginAsAdmin` to
 * avoid a full page load + shell check per test (1-3s saved per call).
 */
export async function sessionLooksValid(page: Page): Promise<boolean> {
  try {
    const cookies = await page
      .context()
      .cookies()
      .catch(() => []);
    const sessionCookie = cookies.find((c) => SESSION_COOKIE_RE.test(c.name));
    const headers: Record<string, string> = { Accept: "application/json" };
    if (sessionCookie) {
      headers["Cookie"] = `${sessionCookie.name}=${sessionCookie.value}`;
    }
    const res = await page.request.get("/api/user", { headers });
    if (!res.ok()) return false;
    const body = await res.json().catch(() => null);
    if (!body) return false;
    // GET /api/user returns { success: true, data: [users] } — the legacy
    // fields (user/_id/email/users) never existed on this endpoint, so the
    // old probe could never succeed and every ensureAuthenticated call fell
    // through to a full DB reset (cross-spec landmine). Accept the real
    // envelope shape; keep the legacy fields for other endpoints.
    return (
      (body.success === true &&
        (Array.isArray(body.data) || (body.data && typeof body.data === "object"))) ||
      Boolean(body.user || body._id || body.email || body.users)
    );
  } catch {
    return false;
  }
}

export async function ensureAuthenticated(page: Page): Promise<void> {
  await page.addInitScript(
    ({ consent }) => {
      window.sessionStorage.setItem("sveltycms_welcome_modal_shown", "true");
      window.localStorage.setItem("sveltycms_consent", consent);
      window.localStorage.setItem("sveltycms-welcome-seen", "true");
    },
    { consent: CONSENT_VALUE },
  );
  if (await sessionLooksValid(page)) {
    await saveCachedAdminSession(page);
    return;
  }
  if (await tryRestoreCachedAdminSession(page)) return;
  for (const attempt of ["login", "seed+login", "reset+seed+login"]) {
    try {
      if (attempt === "reset+seed+login") {
        clearCachedAdminSession();
        await postTesting(page, { action: "reset" }).catch(() => null);
      }
      const res = await page.request.post("/api/testing", {
        headers: TEST_API_HEADERS,
        data: {
          action: attempt.includes("seed") ? "seed" : "login",
          email: ADMIN_CREDENTIALS.email,
          password: ADMIN_CREDENTIALS.password,
        },
      });
      if (res.ok()) await applySessionCookie(page, res).catch(() => false);
      if (await sessionLooksValid(page)) {
        await saveCachedAdminSession(page);
        return;
      }
    } catch {
      /* retry */
    }
  }
  throw new Error("ensureAuthenticated: failed after all attempts");
}

// ── Seed individual entities ───────────────────────────────────────────

export async function seedWebhook(
  page: Requestish,
  options: { name?: string; url?: string; events?: string[]; active?: boolean; id?: string } = {},
): Promise<{ id: string; name: string; url: string }> {
  const stamp = Date.now().toString(36);
  const body = await postTesting(page, {
    action: "seed-webhook",
    name: options.name ?? `E2E Webhook ${stamp}`,
    url: options.url ?? `https://example.com/e2e-hook/${stamp}`,
    events: options.events ?? ["entry:publish"],
    active: options.active !== false,
    id: options.id,
  });
  const wh = body.webhook || body.data;
  if (!wh?.id) throw new Error(`seed-webhook: missing id ${JSON.stringify(body).slice(0, 300)}`);
  return { id: String(wh.id), name: String(wh.name), url: String(wh.url) };
}

export async function deleteWebhook(page: Requestish, id: string) {
  await postTesting(page, { action: "delete-webhook", id });
}

export async function seedAutomation(
  page: Requestish,
  options: {
    name?: string;
    description?: string;
    active?: boolean;
    id?: string;
    trigger?: Record<string, unknown>;
    operations?: unknown[];
  } = {},
): Promise<{ id: string; name: string }> {
  const stamp = Date.now().toString(36);
  const body = await postTesting(page, {
    action: "seed-automation",
    name: options.name ?? `E2E Automation ${stamp}`,
    description: options.description ?? "Seeded for E2E",
    active: options.active !== false,
    id: options.id,
    trigger: options.trigger,
    operations: options.operations,
  });
  const flow = body.flow || body.data;
  if (!flow?.id)
    throw new Error(`seed-automation: missing id ${JSON.stringify(body).slice(0, 300)}`);
  return { id: String(flow.id), name: String(flow.name) };
}

export async function deleteAutomation(page: Requestish, id: string) {
  await postTesting(page, { action: "delete-automation", id });
}

export async function seedWorkflow(
  page: Requestish,
  options: { collectionId?: string; id?: string; name?: string } = {},
): Promise<{ _id: string; collectionId: string }> {
  const stamp = Date.now().toString(36);
  const body = await postTesting(page, {
    action: "seed-workflow",
    collectionId: options.collectionId ?? `e2e_wf_${stamp}`,
    id: options.id,
    name: options.name ?? `E2E Workflow ${stamp}`,
  });
  const wf = body.workflow || body.data;
  if (!wf?._id && !wf?.id)
    throw new Error(`seed-workflow: missing id ${JSON.stringify(body).slice(0, 300)}`);
  return { _id: String(wf._id || wf.id), collectionId: String(wf.collectionId) };
}

export async function deleteWorkflow(page: Requestish, id: string) {
  await postTesting(page, { action: "delete-workflow", id });
}

export async function enablePlugin(page: Requestish, pluginId: string, enabled = true) {
  return postTesting(page, { action: "enable-plugin", pluginId, enabled });
}

/** Seed a password_reset token that is already expired (for TOKEN_EXPIRED toast E2E). */
export async function seedExpiredPasswordReset(
  page: Requestish,
  options: { email?: string } = {},
): Promise<{ token: string; email: string; userId: string; expires: string }> {
  const body = await postTesting(page, {
    action: "seed-expired-password-reset",
    email: options.email ?? ADMIN_CREDENTIALS.email,
  });
  if (!body.token || !body.email) {
    throw new Error(
      `seed-expired-password-reset missing token/email: ${JSON.stringify(body).slice(0, 300)}`,
    );
  }
  return {
    token: String(body.token),
    email: String(body.email),
    userId: String(body.userId || ""),
    expires: String(body.expires || ""),
  };
}

/**
 * Allow the app server to reach one exact origin (scheme + host + port).
 *
 * The production SSRF guard blocks loopback; a zero-mock E2E that ingests a
 * remote URL needs the server to reach a fixture the test owns. The testing
 * action is fail-closed and delegates to `allowTestEgressOrigin()`, which
 * itself refuses to run outside TEST_MODE/PLAYWRIGHT_TEST.
 */
export async function allowTestEgressOrigin(page: Requestish, origin: string): Promise<void> {
  await postTesting(page, { action: "allow-egress-origin", origin });
}

/** Seed media rows with distinct metadata for ?jsonPath= filter tests. */
export async function seedMediaWithMetadata(
  page: Requestish,
  options: { email?: string; items?: Record<string, unknown>[] } = {},
): Promise<{
  items: Array<{ _id: string; hash: string; filename: string; metadata: unknown }>;
  matchingHash: string;
  nonMatchingHash: string;
}> {
  const body = await postTesting(page, {
    action: "seed-media-with-metadata",
    email: options.email,
    items: options.items,
  });
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length < 2) {
    throw new Error(
      `seed-media-with-metadata expected ≥2 items: ${JSON.stringify(body).slice(0, 300)}`,
    );
  }
  return {
    items,
    matchingHash: String(body.matchingHash || items[0]?.hash),
    nonMatchingHash: String(body.nonMatchingHash || items[1]?.hash),
  };
}

// ── State orchestration ────────────────────────────────────────────────

export async function seedReadyState(baseUrl?: string) {
  const url =
    (baseUrl || process.env.PLAYWRIGHT_TEST_BASE_URL || "http://127.0.0.1:4173") + "/api/testing";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "x-test-mode": "true",
      "x-test-secret": TEST_API_SECRET,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action: "reset-to-state",
      state: "ready",
      email: ADMIN_CREDENTIALS.email,
      password: ADMIN_CREDENTIALS.password,
    }),
  });
  if (!res.ok) throw new Error(`seedReadyState failed: ${res.status} ${await res.text()}`);
}

export async function resetToSetupMode(baseUrl?: string) {
  const url =
    (baseUrl || process.env.PLAYWRIGHT_TEST_BASE_URL || "http://127.0.0.1:4173") + "/api/testing";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "x-test-mode": "true",
      "x-test-secret": TEST_API_SECRET,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "reset-to-state", state: "setup" }),
  });
  if (!res.ok) throw new Error(`resetToSetupMode failed: ${res.status} ${await res.text()}`);
}

// ── User / trash / settings fixtures (AGENTS.md testing-API helpers) ─────

/** Canonical role fixtures used by user-management & RBAC E2E. */
export const TEST_USERS = {
  admin: { email: USERS.admin.email, password: USERS.admin.password, role: "admin" as const },
  developer: {
    email: USERS.developer.email,
    password: USERS.developer.password,
    role: "developer" as const,
  },
  editor: { email: USERS.editor.email, password: USERS.editor.password, role: "editor" as const },
  viewer: { email: USERS.viewer.email, password: USERS.viewer.password, role: "viewer" as const },
};

export type TestUserKey = keyof typeof TEST_USERS;

/** Ensure a named fixture user exists (create or unblock). */
export async function prepareTestUser(page: Requestish, key: TestUserKey | string) {
  const fixture =
    key in TEST_USERS
      ? TEST_USERS[key as TestUserKey]
      : { email: String(key), password: TEST_PASSWORD, role: "editor" };
  return postTesting(page, {
    action: "prepare-test-user",
    email: fixture.email,
    password: fixture.password,
    role: fixture.role,
    username: fixture.email.split("@")[0],
  });
}

/** Seed developer/editor/viewer fixtures (idempotent via prepare-test-user). */
export async function seedTestUsers(page: Requestish) {
  for (const key of ["developer", "editor", "viewer"] as const) {
    await prepareTestUser(page, key);
  }
  return { success: true };
}

/** Bulk-create users for pagination E2E. */
export async function seedBulkUsers(
  page: Requestish,
  countOrOptions:
    | number
    | { count?: number; role?: string; prefix?: string; password?: string } = {},
) {
  const options =
    typeof countOrOptions === "number" ? { count: countOrOptions } : (countOrOptions ?? {});
  return postTesting(page, {
    action: "bulk-create-users",
    count: options.count ?? 12,
    role: options.role ?? "editor",
    prefix: options.prefix,
    password: options.password ?? TEST_PASSWORD,
  });
}

/** Update a private setting (e.g. USE_2FA) for fixture state. */
export async function setTestSetting(page: Requestish, key: string, value: unknown) {
  return postTesting(page, { action: "set-setting", key, value });
}

/** Seed soft-deleted entry for trash restore E2E. */
export async function seedTrash(
  page: Requestish,
  options: { collectionId?: string; entryId?: string; title?: string } = {},
) {
  const body = await postTesting(page, {
    action: "seed-trash",
    collectionId: options.collectionId,
    entryId: options.entryId,
    title: options.title,
  });
  return {
    collectionId: String(body.collectionId || options.collectionId || "e2e_trash_fixture"),
    entryId: String(body.entryId || options.entryId || ""),
    title: String(body.title || options.title || ""),
  };
}

/** Permanently purge a trash fixture entry. */
export async function purgeTrash(
  page: Requestish,
  collectionIdOrOpts: string | { collectionId: string; entryId: string },
  entryId?: string,
) {
  const collectionId =
    typeof collectionIdOrOpts === "string" ? collectionIdOrOpts : collectionIdOrOpts.collectionId;
  const id =
    typeof collectionIdOrOpts === "string" ? String(entryId || "") : collectionIdOrOpts.entryId;
  return postTesting(page, {
    action: "purge-trash",
    collectionId,
    entryId: id,
  });
}

/**
 * Seed a registration invite token (user_invite) for token-list E2E.
 * Uses testing seed-invite-token action.
 */
export async function seedInviteToken(
  page: Requestish,
  options: { email?: string; role?: string } = {},
): Promise<{ token: string; email: string }> {
  const email = options.email || `invite_${Date.now()}@example.com`;
  const body = await postTesting(page, {
    action: "seed-invite-token",
    email,
    role: options.role || "editor",
  });
  if (!body.token) {
    throw new Error(`seed-invite-token missing token: ${JSON.stringify(body).slice(0, 300)}`);
  }
  return { token: String(body.token), email: String(body.email || email) };
}

/**
 * Optional infrastructure gate for UDH Postgres fixtures etc.
 * REQUIRE_OPTIONAL_INFRA=true → hard-fail; otherwise skip via provided skip fn.
 */
export function handleOptionalInfraUnavailable(
  kind: string,
  message: string,
  skip: (condition: boolean, description: string) => void,
): void {
  const requireInfra =
    process.env.REQUIRE_OPTIONAL_INFRA === "true" || process.env.REQUIRE_OPTIONAL_INFRA === "1";
  if (requireInfra) {
    throw new Error(`[optional-infra:${kind}] ${message}`);
  }
  skip(true, `[optional-infra:${kind}] ${message}`);
}

// Re-export for convenience
export { ADMIN_CREDENTIALS };
