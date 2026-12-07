/**
 * @file src/routes/setup/setup.remote.ts
 * @description Setup Remote Functions — database testing, seeding, completion, email, and Redis.
 *
 * All exports MUST be SvelteKit remote functions (command/query wrappers).
 * Type definitions are in setup-types.ts to avoid exporting plain interfaces here.
 */

import { query, command, getRequestEvent } from "$app/server";
import { logger } from "@utils/logger";
import * as v from "valibot";
import type { AdminUser, DbConfig, SystemSettings } from "./setup-types";
import { lazyModule } from "@utils/lazy-module";
import { isSetupCompleteAsync } from "@utils/server/setup-check";
import { raise } from "@utils/error-handling";
import {
  assertSetupAccessAllowed,
  assertSetupToken,
  readSetupTokenFromRequest,
  resolveSetupClientAddress,
} from "@src/services/setup/setup-token.server";

const optionalEmptySchema = v.optional(v.object({}), {});
const dbConfigSchema = v.looseObject({
  type: v.pipe(v.string(), v.minLength(1), v.maxLength(32)),
  host: v.string(),
  port: v.union([v.number(), v.string()]),
  name: v.string(),
  user: v.optional(v.string()),
  password: v.optional(v.string()),
});
const systemSettingsSchema = v.optional(v.looseObject({}), {});
const adminUserSchema = v.pipe(
  v.object({
    username: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    email: v.pipe(v.string(), v.minLength(3), v.maxLength(254)),
    password: v.pipe(
      v.string(),
      v.trimmed("Password must not start or end with whitespace."),
      v.minLength(1),
      v.maxLength(1024),
    ),
    // `setup.server.ts` validates the wizard payload with `setupAdminSchema`
    // (strictObject) — the confirmation field must survive this boundary.
    confirmPassword: v.pipe(
      v.string(),
      v.trimmed("Password must not start or end with whitespace."),
      v.minLength(1),
      v.maxLength(1024),
    ),
  }),
  v.check((input) => input.password === input.confirmPassword, "The passwords do not match."),
);
const emailSettingsSchema = v.optional(
  v.object({
    skipWelcomeEmail: v.optional(v.boolean()),
    smtpConfigured: v.optional(v.boolean()),
    host: v.optional(v.string()),
    port: v.optional(v.string()),
    user: v.optional(v.string()),
    password: v.optional(v.string()),
    from: v.optional(v.string()),
    secure: v.optional(v.boolean()),
  }),
  {},
);
const testDatabaseConnectionSchema = v.object({
  configData: dbConfigSchema,
  createIfMissing: v.optional(v.boolean(), false),
  allowOverwrite: v.optional(v.boolean(), false),
  ownsDatabase: v.optional(v.boolean(), false),
});
const seedDatabaseSchema = v.object({
  configData: dbConfigSchema,
  systemData: systemSettingsSchema,
});
const completeSetupSchema = v.object({
  database: dbConfigSchema,
  admin: adminUserSchema,
  system: systemSettingsSchema,
  emailSettings: emailSettingsSchema,
});
const testEmailConnectionSchema = v.object({
  host: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
  port: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535)),
  user: v.string(),
  password: v.string(),
  from: v.string(),
  secure: v.boolean(),
  testEmail: v.pipe(v.string(), v.minLength(3), v.maxLength(254)),
});
const testRedisConnectionSchema = v.object({
  host: v.optional(v.pipe(v.string(), v.maxLength(255)), "localhost"),
  port: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535)), 6379),
  password: v.optional(v.pipe(v.string(), v.maxLength(1024))),
});
const ALLOWED_DB_DRIVERS = new Set([
  "mongodb",
  "mongodb+srv",
  "postgresql",
  "mysql",
  "mariadb",
  "sqlite",
]);
const dbDriverTypeSchema = v.pipe(
  v.string(),
  v.check((val) => ALLOWED_DB_DRIVERS.has(val), "Unsupported database driver"),
);

const loadAuthConstantsModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/constants"),
);

const loadSetupServerModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/setup/setup.server"),
);

/**
 * Fail closed before a remote setup command runs: no `SETUP_TOKEN` means the
 * wizard is local-only unless `ALLOW_REMOTE_SETUP=1`. The address adapter may
 * throw; `resolveSetupClientAddress` maps that to `null`, which is remote.
 *
 * Once setup is complete the remote transport must be closed entirely — the
 * loopback exception exists for the *first install* only. Without this check a
 * same-host reverse proxy makes every external request look loopback and an
 * unauthenticated attacker can re-run setup (reset the admin password and
 * overwrite config/private.ts).
 */
async function assertRemoteSetupAllowed(
  event: ReturnType<typeof getRequestEvent> = getRequestEvent(),
): Promise<void> {
  // Authoritative completion check: config/private.ts exists during the wizard
  // (seedDatabase writes it), so the shallow `isSetupComplete()` would block the
  // wizard's own finalize. The async check requires an admin + roles in the DB.
  if (await isSetupCompleteAsync()) {
    raise(403, "Setup already complete", "SETUP_ALREADY_COMPLETE");
  }
  assertSetupAccessAllowed(resolveSetupClientAddress(() => event.getClientAddress()));
}

export const readSetupHints = query(optionalEmptySchema, async () => {
  await assertRemoteSetupAllowed();
  const [{ readFile }, { join }] = await Promise.all([
    import("node:fs/promises"),
    import("node:path"),
  ]);
  try {
    const raw = await readFile(join(process.cwd(), "config", "setup-hints.json"), "utf8");
    const parsed = JSON.parse(raw) as { template?: unknown; db?: unknown };
    return {
      template: typeof parsed.template === "string" ? parsed.template : "",
      db: typeof parsed.db === "string" ? parsed.db : "",
    };
  } catch {
    return { template: "", db: "" };
  }
});

// `command` (POST body) — never `query` (GET). The payload carries the DB
// password, and a GET would land it in access logs, browser history, and
// devtools URLs. Both exports below mutate or probe with credentials.
export const testDatabaseConnection = command(
  testDatabaseConnectionSchema,
  async ({ configData, createIfMissing = false, allowOverwrite = false, ownsDatabase = false }) => {
    const event = getRequestEvent();
    await assertRemoteSetupAllowed(event);
    assertSetupToken(readSetupTokenFromRequest(event.request, event.cookies));
    const { testDatabaseConnection: fn } = await loadSetupServerModule();
    return fn(configData as DbConfig, createIfMissing, allowOverwrite, ownsDatabase);
  },
);

export const seedDatabase = command(seedDatabaseSchema, async ({ configData, systemData = {} }) => {
  const event = getRequestEvent();
  await assertRemoteSetupAllowed(event);
  assertSetupToken(readSetupTokenFromRequest(event.request, event.cookies));
  const { seedDatabase: fn } = await loadSetupServerModule();
  return fn(configData as DbConfig, systemData as SystemSettings);
});

export const completeSetup = command(
  completeSetupSchema,
  async ({ database, admin, system = {}, emailSettings = {} }) => {
    const event = getRequestEvent();
    await assertRemoteSetupAllowed(event);
    // The credential stays out of the command schema/output: it travels via the
    // `x-setup-token` header or the HttpOnly proof cookie set by `/setup?setup_token=…`.
    const setupToken = readSetupTokenFromRequest(event.request, event.cookies);
    const { completeSetup: fn } = await loadSetupServerModule();
    const result = await fn(
      database as DbConfig,
      admin as AdminUser,
      system as SystemSettings,
      emailSettings,
      { setupToken: setupToken ?? undefined },
    );

    if (result.success && result.sessionCookie) {
      try {
        const [{ getSessionCookieName, isSecureCookieContext }, { invalidateSetupCache }] =
          await Promise.all([loadAuthConstantsModule(), import("@src/utils/server/setup-check")]);
        const isSecure = isSecureCookieContext(event.url.protocol, event.url.hostname);
        const cookieName = getSessionCookieName(isSecure);
        event.cookies.set(cookieName, result.sessionCookie.value, {
          ...result.sessionCookie.attributes,
          secure: isSecure,
          path: "/",
        } as any);
        // Also invalidate setup cache immediately so handleSystemState allows requests
        invalidateSetupCache(false, true);
      } catch (err) {
        logger.error("Failed to set session cookie in setup.remote.ts:", err);
      }
    }

    return result;
  },
);

export const testEmailConnection = command(testEmailConnectionSchema, async (cfg) => {
  const event = getRequestEvent();
  await assertRemoteSetupAllowed(event);
  assertSetupToken(readSetupTokenFromRequest(event.request, event.cookies));
  const { testEmailConnection: fn } = await loadSetupServerModule();
  return fn(cfg);
});

export const testRedisConnection = command(
  testRedisConnectionSchema,
  async ({ host = "localhost", port = 6379, password }) => {
    const event = getRequestEvent();
    await assertRemoteSetupAllowed(event);
    assertSetupToken(readSetupTokenFromRequest(event.request, event.cookies));
    const { testRedisConnection: fn } = await loadSetupServerModule();
    return fn(host, port, password);
  },
);

export const probeRedis = query(optionalEmptySchema, async () => {
  const event = getRequestEvent();
  await assertRemoteSetupAllowed(event);
  assertSetupToken(readSetupTokenFromRequest(event.request, event.cookies));
  const { probeRedis: fn } = await loadSetupServerModule();
  return fn();
});

export const installDatabaseDriver = command(dbDriverTypeSchema, async (dbType) => {
  const event = getRequestEvent();
  await assertRemoteSetupAllowed(event);
  assertSetupToken(readSetupTokenFromRequest(event.request, event.cookies));
  const [{ execFile }, { existsSync }, { join }, { promisify }] = await Promise.all([
    import("node:child_process"),
    import("node:fs"),
    import("node:path"),
    import("node:util"),
  ]);

  // execFile — never exec: package names must never reach a shell (see
  // src/routes/setup/+page.server.ts for the same hardening).
  const execFileAsync = promisify(execFile);
  const DRIVER_PACKAGES: Record<string, string> = {
    mongodb: "mongoose",
    "mongodb+srv": "mongoose",
    postgresql: "postgres",
    mysql: "mysql2",
    mariadb: "mysql2",
    sqlite: "bun:sqlite",
  };

  const packageName = DRIVER_PACKAGES[dbType];
  if (!packageName || dbType === "sqlite") {
    return {
      success: true,
      message: "No driver installation needed (or invalid type).",
    };
  }

  try {
    try {
      await import(/* @vite-ignore */ packageName);
      return {
        success: true,
        message: `Driver ${packageName} is already installed.`,
        alreadyInstalled: true,
        package: packageName,
      };
    } catch {
      // Install needed
    }

    const cwd = process.cwd();
    let pm = "npm";
    if (existsSync(join(cwd, "bun.lock"))) {
      pm = "bun";
    } else if (existsSync(join(cwd, "yarn.lock"))) {
      pm = "yarn";
    } else if (existsSync(join(cwd, "pnpm-lock.yaml"))) {
      pm = "pnpm";
    }

    logger.info(`Installing ${packageName} using ${pm}...`);
    // Args array — no shell involved, packageName can never inject commands.
    const args = pm === "npm" ? ["install", packageName] : ["add", packageName];
    const { stdout, stderr } = await execFileAsync(pm, args, {
      cwd,
      timeout: 120_000,
    });
    logger.info("Installation output:", stdout + stderr);

    return {
      success: true,
      message: `Successfully installed ${packageName}.`,
      package: packageName,
    };
  } catch (error: any) {
    logger.error("Driver installation failed:", error);
    return {
      success: false,
      error: `Installation failed: ${error.message}`,
    };
  }
});
