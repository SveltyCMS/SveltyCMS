/**
 * @file src/routes/api/[...path]/handlers/setup.ts
 * @description First-time setup and initialization — database testing, seeding, admin creation, and reinitialization.
 *
 * Responsibilities:
 * - Setup completion gating (403 once setup is done, except reinitialize)
 * - Database connection testing with adapter isolation
 * - Database seeding with critical + background task orchestration
 * - Admin user creation with secure session cookie
 * - System reinitialization for recovery scenarios
 */
import { withSystemScope } from "@src/databases/system-tenant-scope";

const loadAuthConstantsModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/constants"),
);

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));
const loadSetupCheck = /* @__PURE__ */ lazyModule(() => import("@src/utils/server/setup-check"));
const loadTestBypass = /* @__PURE__ */ lazyModule(() => import("@utils/test-bypass.server"));
const loadSetupServer = /* @__PURE__ */ lazyModule(
  () => import("@src/services/setup/setup.server"),
);
const loadSetupUtils = /* @__PURE__ */ lazyModule(() => import("@src/services/setup/setup-utils"));
const loadSetupSeed = /* @__PURE__ */ lazyModule(() => import("@src/services/setup/seed"));
const loadWritePrivateConfig = /* @__PURE__ */ lazyModule(
  () => import("@src/services/setup/write-private-config"),
);
const loadAuthModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/auth"));
const loadSessionManager = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/session-manager"),
);

import { logger } from "@utils/logger";
import { AppError, isAppError, raise } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import { successResponse } from "./base";
import { safeParse } from "valibot";
import { databaseConfigSchema, type DatabaseConfig } from "@src/databases/schemas";
import { setupAdminSchema } from "@utils/schemas";
import { SESSION_COOKIE_NAME, isAdmin } from "@src/databases/auth/constants";
import type { ISODateString } from "@src/databases/db-interface";
import { setupManager } from "@src/services/setup/setup-manager";
import { resolveTestMode } from "@utils/hook-utils";
import {
  assertSetupAccessAllowed,
  assertSetupToken,
  resolveSetupClientAddress,
  withSetupCompletionLock,
} from "@src/services/setup/setup-token.server";
import { lazyModule } from "@utils/lazy-module";

// ─── Main Dispatcher ─────────────────────────────────────────────────────────

export async function handleSetupRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  _tenantId: DatabaseId,
  segments: string[],
) {
  const { request, url } = event;
  const action = segments[1] as string;

  try {
    // The read-only `status` probe stays public and needs neither the
    // setup-check/test-bypass modules nor the completion check — answer it
    // before loading either.
    if (action === "status") {
      return request.method === "GET" ? handleSetupStatus(event) : notAllowed();
    }

    // ── Setup completion gating (defense-in-depth with handleSystemState) ──
    // After setup: block all unauthenticated setup mutations. Recovery
    // "reinitialize" requires a real admin session (not the synthetic turbo user).
    const { isSetupCompleteAsync } = await loadSetupCheck();
    const setupDone = await isSetupCompleteAsync();
    // 🔒 Fail closed: while setup is incomplete and no `SETUP_TOKEN` is configured,
    // setup access is local-only unless `ALLOW_REMOTE_SETUP=1`. An address the
    // adapter cannot resolve is treated as remote. Post-install, `setupDone`
    // short-circuits this gate and the completion checks below stay authoritative.
    // The read-only `status` probe stays public (documented contract); every
    // mutating action and setup probe below is gated.
    assertSetupAccessAllowed(
      resolveSetupClientAddress(() => event.getClientAddress()),
      {
        setupComplete: setupDone,
      },
    );

    if (setupDone) {
      // Post-install only: the test-secret escape and the admin gate. A fresh
      // wizard never loads test-bypass nor compares a secret.
      const { constantTimeCompare } = await loadTestBypass();
      const testSecret = process.env.TEST_API_SECRET;
      const suppliedTestSecret = request.headers.get("x-test-secret") ?? "";
      const isTestReq =
        Boolean(testSecret) &&
        resolveTestMode(process.env) &&
        constantTimeCompare(suppliedTestSecret, testSecret ?? "");

      if (!isTestReq) {
        // complete/seed/test-db must never run after install (admin takeover class)
        if (action === "complete" || action === "seed-db" || action === "test-db") {
          throw new AppError(
            "Setup is already complete. Use the Admin panel for further configuration.",
            403,
            "SETUP_ALREADY_COMPLETE",
          );
        }
        // reinitialize is recovery-only — real admin session required
        const caller = event.locals.user;
        const isRealAdmin =
          !!caller &&
          caller._id !== "system" &&
          caller.email !== "system@sveltycms" &&
          isAdmin(caller);
        if (action === "reinitialize" && !isRealAdmin) {
          throw new AppError(
            "Reinitialize requires an authenticated administrator session.",
            403,
            "SETUP_REINIT_FORBIDDEN",
          );
        }
      }
    }

    // ── Route by action ──
    switch (action) {
      case "test-db":
        return request.method === "POST" ? handleTestDatabase(event) : notAllowed();

      case "seed-db":
        return request.method === "POST" ? handleSeedDatabase(event) : notAllowed();

      case "complete":
        return request.method === "POST" ? handleCompleteSetup(event, cms, url) : notAllowed();

      case "reinitialize":
        return request.method === "POST" ? handleReinitialize(event, cms) : notAllowed();

      default:
        raise(404, `Setup action '${action}' not implemented`);
    }
  } catch (err: any) {
    // Expected AppErrors (setup already complete, etc.) should not log noisy traces
    if (!isAppError(err)) {
      logger.error(`[SetupRoute Error] ${action}:`, err);
    }
    if (isAppError(err)) throw err;
    raise(500, err.message || "Setup operation failed");
  }
}

// ─── Setup Handlers ──────────────────────────────────────────────────────────

/** Returns setup status — whether the system has been configured. */
async function handleSetupStatus(event: RequestEvent) {
  // Same config-presence source the dispatcher uses, so the public probe and the
  // setup gates cannot disagree. The module is process-cached after first load.
  const { isSetupComplete } = await loadSetupCheck();
  const isInitialized = isSetupComplete();
  return successResponse(event, {
    status: isInitialized ? "ready" : "pending",
    initialized: isInitialized,
  });
}

/**
 * Tests a database configuration by creating an isolated adapter connection,
 * checking health, and cleanly disconnecting.
 */
async function handleTestDatabase(event: RequestEvent) {
  // Body is consumed exactly once — the setup token may be in the payload.
  const configData = await event.request.json();
  assertSetupToken(readSetupTokenFromBody(event, configData));
  // Never forward the credential into the adapter config validator.
  delete configData.setupToken;

  // Normalize port
  if (configData.port === "" || configData.port === null) {
    configData.port = undefined;
  } else if (typeof configData.port === "string") {
    configData.port = Number(configData.port);
  }

  // Validate port range (1-65535)
  if (typeof configData.port === "number" && isFinite(configData.port)) {
    if (configData.port < 1 || configData.port > 65535) {
      throw new AppError(
        `Invalid port number: ${configData.port}. Must be between 1 and 65535.`,
        400,
      );
    }
  }

  const { success, issues, output: dbConfig } = safeParse(databaseConfigSchema, configData);
  if (!success || !dbConfig) {
    throw new AppError("Invalid database configuration", 400, "VALIDATION_ERROR", issues);
  }

  // Shared read-only probe: no DB file/schema creation, no seeding and no
  // config/private.ts write — provisioning is deferred to the seed/complete steps.
  const { testDatabaseConnection } = await loadSetupServer();
  const result = await testDatabaseConnection(
    { ...dbConfig, port: dbConfig.port ?? "" },
    false,
    false,
    false,
  );
  if (!result.success) {
    const message = "error" in result ? result.error : "Database connection failed";
    throw new AppError(`Failed to connect/test DB: ${message}`, 400, "DB_CONNECT_ERROR");
  }

  return successResponse(event, result);
}

/**
 * Initiates database seeding.
 * Writes the private config, invalidates the setup cache, initializes the
 * adapter, and starts the critical seeding process with background task support.
 */
async function handleSeedDatabase(event: RequestEvent) {
  const body = await event.request.json();
  assertSetupToken(readSetupTokenFromBody(event, body));
  const { config: dbConfig } = body;

  // Validate that the target database is not already seeded with admins (Setup Hijack Protection)
  await verifyDatabaseUnseeded(dbConfig);

  // Write private config and invalidate cache
  const { writePrivateConfig } = await loadWritePrivateConfig();
  await writePrivateConfig(dbConfig);

  const { invalidateSetupCache } = await loadSetupCheck();
  invalidateSetupCache(true);

  // Initialize adapter and start seeding
  const [{ getSetupDatabaseAdapter }, { initSystemFast }] = await Promise.all([
    loadSetupUtils(),
    loadSetupSeed(),
  ]);
  const adapterWrapper = await getSetupDatabaseAdapter(dbConfig, {
    createIfMissing: true,
  });
  const dbAdapter = adapterWrapper.dbAdapter;

  const { criticalPromise, backgroundTask } = await initSystemFast(dbAdapter);

  setupManager.startSeeding(async () => {
    await criticalPromise;
    setupManager.startBackgroundWork(backgroundTask);
  });

  return successResponse(event, {
    success: true,
    message: "Database seeding process initiated successfully",
  });
}

/**
 * Completes the setup process:
 * 1. Waits for critical seeding to finish
 * 2. Creates the admin user with a session
 * 3. Sets the secure session cookie
 * 4. Initializes the system with the final configuration
 */
async function handleCompleteSetup(event: RequestEvent, _cms: LocalCMS, url: URL) {
  // Fail-closed: never mint admin sessions after install (even if entry gate missed)
  const { isSetupComplete } = await loadSetupCheck();
  if (isSetupComplete()) {
    throw new AppError(
      "Setup is already complete. Use the Admin panel for further configuration.",
      403,
      "SETUP_ALREADY_COMPLETE",
    );
  }

  // The body is consumed exactly once: the setup token may travel in the JSON
  // payload, and `Request.json()` cannot be read twice.
  const body = await event.request.json();
  assertSetupToken(readSetupTokenFromBody(event, body));
  const { database, admin, system = {} } = body;

  // The admin-count check and createUserAndSession are not atomic. Serialize the
  // whole critical section with the remote-command path through the process-wide
  // lock so two concurrent completions cannot both pass the check.
  return withSetupCompletionLock(async () => {
    // Re-check after waiting: a concurrent completion may have committed while
    // this request was queued on the lock.
    if (isSetupComplete()) {
      raise(
        403,
        "Setup is already complete. Use the Admin panel for further configuration.",
        "SETUP_ALREADY_COMPLETE",
      );
    }
    return completeSetupCriticalSection(event, database, admin, system, url);
  });
}

/** Runs inside {@link withSetupCompletionLock} — never call it directly. */
async function completeSetupCriticalSection(
  event: RequestEvent,
  database: DatabaseConfig,
  admin: unknown,
  system: Record<string, unknown>,
  url: URL,
) {
  // Wait for critical seeding to finish
  await setupManager.waitTillDone();

  // Hijack protection: refuse if DB already has administrators (missing private.ts case)
  await verifyDatabaseUnseeded(database);

  // Get adapter and keep it alive for authentication
  const { getSetupDatabaseAdapter } = await loadSetupUtils();
  const adapterWrapper = await getSetupDatabaseAdapter(database, {
    createIfMissing: true,
  });
  const dbAdapter = adapterWrapper.dbAdapter;

  // Validate admin data
  const adminValidation = safeParse(setupAdminSchema, admin);
  if (!adminValidation.success) {
    await dbAdapter.disconnect();
    throw new AppError("Invalid administrator data provided", 400, "ADMIN_VALIDATION_FAILED");
  }
  const adminData = adminValidation.output;

  // Create admin user and session
  const [{ Auth }, { getDefaultSessionStore }] = await Promise.all([
    loadAuthModule(),
    loadSessionManager(),
  ]);
  const setupAuth = new Auth(dbAdapter, getDefaultSessionStore());

  const authResult = await setupAuth.createUserAndSession(
    {
      username: adminData.username,
      email: adminData.email,
      password: adminData.password,
      role: "admin" as any,
      isAdmin: true,
      isRegistered: true,
    },
    {
      expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() as ISODateString,
    },
    { ...withSystemScope("setup"), allowPrivilegeEscalation: true },
  );

  if (!authResult.success || !authResult.data) {
    throw new AppError("Failed to create admin user during setup", 500, "ADMIN_CREATION_FAILED");
  }

  // Set secure session cookie
  const session = authResult.data.session;
  const { isSecureCookieContext } = await loadAuthConstantsModule();
  const isSecure = isSecureCookieContext(url.protocol, url.hostname);
  const cookieName = isSecure ? `__Host-${SESSION_COOKIE_NAME}` : SESSION_COOKIE_NAME;

  event.cookies.set(cookieName, session._id as string, {
    path: "/",
    httpOnly: true,
    sameSite: isSecure ? "strict" : "lax",
    secure: isSecure,
    maxAge: 60 * 60 * 24, // 24 hours
  });

  // Finalize system configuration
  const { initializeWithConfig } = await loadDbModule();
  await initializeWithConfig({
    DB_TYPE: database.type,
    DB_HOST: database.host,
    DB_PORT: Number(database.port),
    DB_NAME: database.name,
    DB_USER: database.user || "",
    DB_PASSWORD: database.password || "",
    USE_REDIS: system.useRedis,
    REDIS_HOST: system.redisHost,
    REDIS_PORT: Number(system.redisPort),
  } as any);

  // Invalidate setup cache so the system performs a fresh deep check on the next request
  const { invalidateSetupCache } = await loadSetupCheck();
  invalidateSetupCache(true);

  return successResponse(event, {
    success: true,
    message: "SveltyCMS setup complete and environment initialized.",
  });
}

/** Reinitializes the system (allowed after setup is complete — recovery tool). */
async function handleReinitialize(event: RequestEvent, cms: LocalCMS) {
  const body = await event.request.json().catch(() => ({}));
  // Post-install recovery still requires the token when one is configured (the
  // address gate is lifted then). No-op when SETUP_TOKEN is unset.
  assertSetupToken(readSetupTokenFromBody(event, body));
  return successResponse(event, await cms.system.reinitialize(body.force ?? true));
}

// ─── Internal ────────────────────────────────────────────────────────────────

function notAllowed(): never {
  throw new AppError("Method not allowed", 405);
}

/**
 * Extracts the setup credential from an already-parsed JSON body. The header
 * wins so infrastructure can inject the secret without rewriting the payload.
 * Callers must parse the request body once and pass it in — `Request.json()`
 * cannot be consumed twice.
 */
function readSetupTokenFromBody(event: RequestEvent, body: unknown): string | null {
  const headerToken = event.request.headers.get("x-setup-token");
  if (headerToken) return headerToken;
  if (body && typeof body === "object") {
    const value = (body as { setupToken?: unknown }).setupToken;
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

// Check database state to verify no existing administrators are registered.
// This prevents Setup hijacking if config/private.ts is lost or corrupted.
async function verifyDatabaseUnseeded(dbConfig: DatabaseConfig) {
  const { getSetupDatabaseAdapter } = await loadSetupUtils();
  let adapterWrapper;
  try {
    adapterWrapper = await getSetupDatabaseAdapter(dbConfig, {
      createIfMissing: false,
      skipModuleInit: true,
      // Read-only guard: never bootstrap system tables while checking for admins.
      readOnlyProbe: true,
    });
    const dbAdapter = adapterWrapper.dbAdapter;
    const adminCountResult = await dbAdapter.auth.getUserCount(
      { role: "admin" },
      withSystemScope("bootstrap"),
    );

    const count =
      typeof adminCountResult === "number"
        ? adminCountResult
        : adminCountResult?.success
          ? adminCountResult.data
          : 0;
    if (count > 0) {
      throw new AppError(
        "Database contains registered administrator accounts. Setup cannot be re-run.",
        403,
        "SETUP_ALREADY_COMPLETE",
      );
    }
  } catch (err: any) {
    if (err instanceof AppError) throw err;
    // Database or table not existing is expected and safe to seed
  } finally {
    if (adapterWrapper?.dbAdapter?.disconnect) {
      await adapterWrapper.dbAdapter.disconnect();
    }
  }
}
