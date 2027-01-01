/**
 * @file src/databases/config-state.ts
 * @description
 * Centralized, type-safe private configuration loader for the CMS.
 * Sources: process env (tests/benchmarks) + `config/private*.ts`, with explicit env
 * overrides taking precedence. Avoids circular dependencies and fragile imports.
 */

import { privateConfigSchema } from "@src/databases/private-config-schema";
import { AppError } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { isIsolatedTestDbName } from "@utils/test-db-safety";
import { isCiRunner, isAutomatedTestHarness } from "@utils/private-config-policy";
import { getHardwareProfile } from "@utils/hardware-profile";
import { safeParse, type InferOutput } from "valibot";
import path from "node:path";
import { mkdirSync } from "node:fs";

/** Read env at runtime — production builds inline bare `process.env.*` to `{}`. */
function runtimeEnv(): NodeJS.ProcessEnv {
  return (globalThis as typeof globalThis & { process?: NodeJS.Process }).process?.env ?? {};
}

function env(key: string): string | undefined {
  return runtimeEnv()[key];
}

if (env("TEST_MODE") === "true" && env("BENCHMARK") !== "true") {
  logger.debug("config-state.ts initialized");
}

// Types based on schema
export type AppPrivateConfig = Readonly<InferOutput<typeof privateConfigSchema>>;
type RawEnv = Partial<Record<string, string | number | boolean>>;

// In-memory singleton
let privateEnv: AppPrivateConfig | null = null;
let loadPromise: Promise<AppPrivateConfig | null> | null = null;

// Monotonic generation counter for the in-memory config. Consumers that cache
// derived state (e.g. the settings cache) stamp their entries with this value
// so a config reload (setPrivateEnv / clearPrivateConfigCache) invalidates
// stale caches — including Redis-backed ones — without a 5-minute TTL wait.
let configStamp = 0;

/** Current config generation. Bumps on every replacement of `privateEnv`. */
export function getConfigStamp(): number {
  return configStamp;
}

export function setPrivateEnv(env: AppPrivateConfig | null) {
  privateEnv = env ? (Object.freeze(env) as AppPrivateConfig) : null;
  loadPromise = null;
  configStamp++;
  dbConfigCache = null;
  connectionStringCache = null;
  dbPoolerConfigCache = null;
  trustedProxiesCache = null;
}

/**
 * Main loader – called once, cached via promise.
 * 🚀 High-ROI: Now ensures config immutability and zero side-effects.
 */
export async function loadPrivateConfig(forceReload = false): Promise<AppPrivateConfig | null> {
  if (privateEnv && !forceReload) return privateEnv;
  // if (loadPromise && !forceReload) return loadPromise;

  loadPromise = (async (): Promise<AppPrivateConfig | null> => {
    try {
      logger.debug("Loading private configuration...");

      const isTest = env("TEST_MODE") === "true" || env("NODE_ENV") === "test";

      // 1. Environment base. SvelteKit 3 moved the dynamic private env to
      // `$app/env/private`, which only exposes variables declared via `defineEnvVars`
      // in `src/env` — this project declares none, so the former
      // `$env/dynamic/private` import resolved to an empty module and only produced
      // the per-boot deprecation warning. `config/private.ts` (step 2) and the
      // explicit env overrides (step 3) are the real sources.
      const svelteEnv: RawEnv = isTest ? (runtimeEnv() as RawEnv) : {};

      let config: RawEnv = { ...svelteEnv };

      // 🚀 HARDENING: If running in test mode and DB_TYPE is in runtime env,
      // strictly prioritize it to avoid config-file pollution from parallel runs.
      if (isTest && env("DB_TYPE")) {
        config.DB_TYPE = env("DB_TYPE");
      }

      // 2. Optional file-based override
      const fileConfig = await loadConfigFromFileIfNeeded(svelteEnv);
      if (fileConfig) {
        config = { ...config, ...fileConfig };
      }

      // 3. Environment variable overrides (always take precedence)
      // `!fileConfig` marks env-only assembly (benchmark/test without a
      // config/private*.ts file) — the sqlite branch supplies a DB_HOST
      // default there so the schema validation below succeeds.
      const overrides = getEnvOverrides(!fileConfig);
      config = { ...config, ...overrides };

      // 4. Validate and Freeze
      const result = safeParse(privateConfigSchema, config);

      if (!result.success) {
        // A REAL configuration attempt — judged from the raw env, not the merged
        // `config`. The env-only branch of getEnvOverrides() synthesizes
        // DB_HOST=127.0.0.1, and reading that back made every config-less process
        // look like "the operator configured something" — so each build printed
        // ERROR lines for a state the private-config policy deliberately created.
        const attemptedConfig = !!(
          fileConfig ||
          svelteEnv.DB_TYPE ||
          svelteEnv.DB_NAME ||
          svelteEnv.DB_HOST ||
          svelteEnv.JWT_SECRET_KEY ||
          svelteEnv.ENCRYPTION_KEY
        );
        const isBenchmark = env("SVELTY_BENCHMARK_SUITE") === "true" || env("BENCHMARK") === "true";
        // Only warn if we actually have some configuration attempted
        // 🚀 BENCHMARK: Suppress noise — bench child process uses HTTP API, not direct DB
        if (attemptedConfig && !isBenchmark) {
          if (isAutomatedTestHarness()) {
            // Harnesses and COMPILE_ALL_ADAPTERS builds may never read the live
            // config/private.ts (private-config-policy), so "no config file" is an
            // expected steady state there — not an operator error.
            logger.debug("Private config not loaded (automated harness, no private.test.ts)");
          } else {
            logger.error("Private config validation failed:", {
              error: result.issues[0]?.message || "Validation failed",
              issues: result.issues.map((i: any) => ({
                path: i.path?.map((p: any) => p.key).join("."),
                message: i.message,
              })),
            });
          }
        }
        return null;
      }

      const validated = result.output;

      // 🚀 DEBUG: Trace benchmark configuration leakage
      if (isTest && (validated.DB_TYPE !== "sqlite" || env("BENCHMARK_DEBUG") === "true")) {
        logger.debug(
          `[Config] Loaded type: ${validated.DB_TYPE}, host: ${validated.DB_HOST}, name: ${validated.DB_NAME}`,
        );
      }

      // 5. Test mode safety checks
      await enforceTestSafety(validated);

      // 🚀 Architectural Refine: config is now immutable
      privateEnv = Object.freeze(validated) as AppPrivateConfig;
      configStamp++;

      logger.debug(`Private config loaded and frozen successfully (DB_TYPE: ${validated.DB_TYPE})`);

      return privateEnv;
    } catch (error: unknown) {
      logger.error("Unexpected error during config loading:", error);

      // A test-DB safety violation means we nearly booted against a non-isolated
      // (potentially production) database. Never let boot continue in that state —
      // continuing previously caused the server to limp forward with DB_TYPE
      // undefined, producing confusing "no such table" errors downstream instead
      // of a clear, immediate failure.
      if (error instanceof AppError && error.code === "TEST_DB_SAFETY_VIOLATION") {
        logger.error("Aborting startup: refusing to boot with an unsafe test DB config.");
        process.exit(1);
      }

      return null;
    }
  })();

  return loadPromise;
}

/** Helper: Load from private.test.ts (automated) or private.ts (live app only). */
async function loadConfigFromFileIfNeeded(svelteEnv: any): Promise<any | null> {
  const isTest = env("TEST_MODE") === "true" || env("NODE_ENV") === "test";
  const isBenchmark = env("SVELTY_BENCHMARK_SUITE") === "true" || env("BENCHMARK") === "true";

  // 🚀 BENCHMARK MODE: Skip file-based config entirely — all values come from env vars
  if (isBenchmark) return null;

  if (!isTest && !shouldUseFileConfig(svelteEnv)) {
    return null; // Prefer pure env in normal/prod runs
  }

  // Automated harnesses must NEVER load config/private.ts (live data risk).
  // See src/utils/private-config-policy.ts
  const { resolvePrivateConfigFileName, assertAutomatedMustNotUseLivePrivateTs } =
    await import("@utils/private-config-policy");
  const filename = resolvePrivateConfigFileName();
  if (filename === "private.ts") {
    // Live app path only — double-check harness flags did not slip through
    assertAutomatedMustNotUseLivePrivateTs("load");
  }
  const configPath = path.resolve(process.cwd(), "config", filename);

  // Defense-in-depth: ensure resolved path stays within config/ directory
  const allowedBase = path.resolve(process.cwd(), "config");
  if (!configPath.startsWith(allowedBase + path.sep)) {
    logger.error(`[Config] Path traversal blocked: ${filename}`);
    return null;
  }

  try {
    const fs = await import("node:fs");
    if (!fs.existsSync(configPath)) {
      logger.debug(`${filename} not found, skipping file config`);
      return null;
    }

    // Use dynamic import with cache bust only in dev/setup
    const { pathToFileURL } = await import("node:url");
    const url = `${pathToFileURL(configPath).href}?t=${Date.now()}`;

    const module = await import(/* @vite-ignore */ url);
    // Security: Do NOT log rawContent. It contains secrets and keys.
    logger.debug(`[Config] Loaded ${filename} successfully.`);
    return module.privateEnv ?? module; // support both export styles
  } catch (err) {
    logger.trace(`Failed to load ${filename}`, {
      error: (err as Error).message,
    });
    return null;
  }
}

/**
 * Extract env overrides cleanly.
 *
 * @param envOnly True when no config/private*.ts file was loaded (benchmark/test
 * env-only assembly). Only then may the sqlite branch inject a DB_HOST default —
 * file-based configs keep full ownership of DB_HOST and a real private.ts missing
 * DB_HOST still fails schema validation.
 * Exported for the regression tests in tests/unit/databases/config-state.test.ts.
 */
export function getEnvOverrides(envOnly = false): Record<string, any> {
  const overrides: Record<string, any> = {};
  const e = runtimeEnv();

  // --- Environment variable overrides ---
  const type = e.DB_TYPE || "sqlite";
  const isSqlite = type.startsWith("sqlite");

  // Database
  if (e.DB_TYPE) overrides.DB_TYPE = e.DB_TYPE;

  // 🚀 HARDENING: Only set relational/network fields if NOT in SQLite mode
  if (!isSqlite) {
    if (e.DB_HOST) overrides.DB_HOST = e.DB_HOST;
    if (e.DB_PORT) overrides.DB_PORT = Number(e.DB_PORT);
    if (e.DB_USER) overrides.DB_USER = e.DB_USER;
    if (e.DB_PASSWORD) overrides.DB_PASSWORD = e.DB_PASSWORD;
  } else if (envOnly) {
    // 🚀 ENV-ONLY SQLITE (benchmark/test without config/private*.ts):
    // privateConfigSchema requires DB_HOST (minLength ≥ 1) while sqlite configs
    // legitimately omit host/port/credentials. Respect an explicit env value,
    // else supply a loopback default so env-only assemblies validate and ALL
    // settings (JWT, session TTL, password policy, …) populate the cache.
    // File-based configs are untouched — a missing DB_HOST in a real
    // config/private.ts still fails validation.
    overrides.DB_HOST = e.DB_HOST || "127.0.0.1";
  }

  if (e.DB_NAME) overrides.DB_NAME = e.DB_NAME;
  if (e.DB_PATH) overrides.DB_PATH = e.DB_PATH;
  if (e.DB_POOL_SIZE) overrides.DB_POOL_SIZE = Number(e.DB_POOL_SIZE);
  if (e.DB_RETRY_ATTEMPTS) overrides.DB_RETRY_ATTEMPTS = Number(e.DB_RETRY_ATTEMPTS);
  if (e.DB_RETRY_DELAY) overrides.DB_RETRY_DELAY = Number(e.DB_RETRY_DELAY);

  // Redis
  if (e.USE_REDIS !== undefined && e.USE_REDIS !== "") {
    overrides.USE_REDIS = e.USE_REDIS === "true";
  }
  if (e.REDIS_HOST) overrides.REDIS_HOST = e.REDIS_HOST;
  if (e.REDIS_PORT) overrides.REDIS_PORT = Number(e.REDIS_PORT);
  if (e.REDIS_PASSWORD) overrides.REDIS_PASSWORD = e.REDIS_PASSWORD;

  // Security & Secrets
  if (e.JWT_SECRET_KEY) overrides.JWT_SECRET_KEY = e.JWT_SECRET_KEY;
  if (e.ENCRYPTION_KEY) overrides.ENCRYPTION_KEY = e.ENCRYPTION_KEY;
  if (e.TEST_API_SECRET) overrides.TEST_API_SECRET = e.TEST_API_SECRET;
  if (e.PREVIEW_SECRET) overrides.PREVIEW_SECRET = e.PREVIEW_SECRET;
  if (e.PASSWORD_MIN_LENGTH) overrides.PASSWORD_MIN_LENGTH = Number(e.PASSWORD_MIN_LENGTH);

  // External CDN
  if (e.CF_API_TOKEN) overrides.CF_API_TOKEN = e.CF_API_TOKEN;
  if (e.CF_ZONE_ID) overrides.CF_ZONE_ID = e.CF_ZONE_ID;
  if (e.CF_PURGE_MODE) overrides.CF_PURGE_MODE = e.CF_PURGE_MODE;

  // Read Replicas (comma-separated list)
  if (e.DB_REPLICA_URLS) {
    overrides.DB_REPLICA_URLS = e.DB_REPLICA_URLS.split(",").map((url) => url.trim());
  }

  // Edge KV
  if (e.EDGE_KV_URL) overrides.EDGE_KV_URL = e.EDGE_KV_URL;
  if (e.EDGE_KV_TOKEN) overrides.EDGE_KV_TOKEN = e.EDGE_KV_TOKEN;

  if (e.CONCURRENT_UPLOAD_SIZE) overrides.CONCURRENT_UPLOAD_SIZE = Number(e.CONCURRENT_UPLOAD_SIZE);

  return overrides;
}

/** Test isolation enforcement — uses the shared classifier for consistency. */
async function enforceTestSafety(config: any) {
  if ((env("TEST_MODE") === "true" || env("NODE_ENV") === "test") && config?.DB_NAME) {
    const dbName = String(config.DB_NAME);
    if (!isIsolatedTestDbName(dbName)) {
      const msg = `SAFETY VIOLATION: Test mode DB_NAME '${dbName}' does not indicate a test database.`;
      logger.error(msg);
      throw new AppError(msg, 500, "TEST_DB_SAFETY_VIOLATION");
    }
    // CI runners create an ephemeral config/private.ts as a mirror of
    // config/private.test.ts. The live-vs-test comparison below is meant
    // to protect local developer machines, where private.ts may point at
    // a real deployment. In CI, private.ts IS the test config — skip.
    if (!isCiRunner(process.env)) {
      // Never connect to the same DB as live config/private.ts (user data)
      try {
        const fs = await import("node:fs");
        const livePath = `${process.cwd()}/config/private.ts`;
        if (fs.existsSync(livePath)) {
          const live = fs.readFileSync(livePath, "utf8");
          const liveDb = live.match(/DB_NAME\s*:\s*['"`]([^'"`]+)['"`]/)?.[1];
          if (liveDb && liveDb === dbName) {
            const msg = `SAFETY VIOLATION: Test mode DB_NAME '${dbName}' matches live config/private.ts. Refusing to use user database for tests.`;
            logger.error(msg);
            throw new AppError(msg, 500, "TEST_DB_SAFETY_VIOLATION");
          }
        }
      } catch (err) {
        if (err instanceof AppError) throw err;
        // Non-fatal: only the live-vs-test comparison is skipped; the isolated
        // test DB_NAME check above still gates the run.
        logger.debug("enforceTestSafety: live config read skipped (non-fatal)", err);
      }
    }
  }
}

/** Optional: Decide when file config is still needed (e.g. during setup) */
function shouldUseFileConfig(_svelteEnv: any): boolean {
  // Always load file config for env merging. In production, config/private.ts carries
  // file-only settings (DEMO, MULTI_TENANT, USE_REDIS, etc.) that are NOT available in
  // process env vars. Skipping the file when DB_TYPE is in env silently drops these
  // settings on every server restart (e.g. after a code deploy), causing demo mode and
  // multi-tenancy to reset.
  //
  // The merge order is: env vars - file config - env overrides, so env vars always win.
  // There is no harm in loading the file when DB_TYPE is set - the env override step
  // (getEnvOverrides) applies afterward with higher precedence.
  return true;
}

// Sync getters (safe after loadPrivateConfig has been called at least once)
export function getPrivateEnv(): AppPrivateConfig | null {
  return privateEnv;
}

// Micro-caches for derived configs
let dbConfigCache: any = null;
let connectionStringCache: string | null = null;
let dbPoolerConfigCache: DbPoolerConfig | null = null;
let trustedProxiesCache: { stamp: number; value: string[] | "all" } | null = null;

export function getDatabaseConfig() {
  if (dbConfigCache) return dbConfigCache;

  const env = getPrivateEnv();
  if (!env) return null;

  const dbType = env.DB_TYPE || "mongodb";
  const host = env.DB_HOST || "localhost";
  const port =
    env.DB_PORT || (dbType === "mongodb" ? 27017 : dbType === "postgresql" ? 5432 : 3306);
  const name = env.DB_NAME || "sveltycms";
  const user = env.DB_USER;
  const password = env.DB_PASSWORD;

  // 🧠 HARDWARE-ADAPTIVE POOL: explicit DB_POOL_SIZE env always wins; otherwise the
  // default scales with the detected machine (weak VPS → small pool, big box → the
  // historical 100-ceiling). SQLite stays at 1 (single-writer file semantics).
  const hwPoolSize = dbType === "sqlite" ? 1 : getHardwareProfile().dbPoolSize;

  dbConfigCache = {
    type: dbType,
    host,
    port,
    name,
    user,
    password,
    poolSize: env.DB_POOL_SIZE || hwPoolSize,
    retryAttempts: env.DB_RETRY_ATTEMPTS || 5,
    retryDelay: env.DB_RETRY_DELAY || 2000,
  };

  return dbConfigCache;
}

/**
 * Enterprise scaling: External DB pooler (PgBouncer etc.) config.
 * All fields optional. When DB_POOLER_URL is set, adapters should prefer it for connections.
 * DB_POOLER_MODE and PREPARE are hints for transaction pooling compatibility (esp. Postgres).
 */
type DbPoolerConfig = {
  type: string;
  url: string;
  mode: string;
  prepare: boolean | undefined;
  enabled: boolean;
};

export function getDbPoolerConfig(): DbPoolerConfig {
  if (dbPoolerConfigCache) return dbPoolerConfigCache;

  const env = getPrivateEnv();
  dbPoolerConfigCache = {
    type: env?.DB_POOLER_TYPE || "",
    url: env?.DB_POOLER_URL || "",
    mode: env?.DB_POOLER_MODE || "transaction",
    prepare: env?.DB_POOLER_PREPARE, // undefined = let adapter decide (true for direct, false for pgbouncer tx)
    enabled: !!(env?.DB_POOLER_TYPE || env?.DB_POOLER_URL),
  };
  return dbPoolerConfigCache;
}

/**
 * Trusted reverse proxies (Nginx, load balancers). Used for X-Forwarded-* trust in rate limiting, auth, security.
 * Supports string "1.2.3.4,10.0.0.0/8" or array. "all" or "*" for dev.
 */
export function getTrustedProxies(): string[] | "all" {
  // Cache the parsed allowlist against the config generation so a changed
  // TRUSTED_PROXIES setting takes effect without a restart (the previous
  // cache lived in hook-utils and was never invalidated).
  const stamp = getConfigStamp();
  if (trustedProxiesCache && trustedProxiesCache.stamp === stamp) {
    return trustedProxiesCache.value;
  }

  const env = getPrivateEnv();
  const raw = env?.TRUSTED_PROXIES;
  let value: string[] | "all";
  if (!raw) value = [];
  else if (raw === "all" || raw === "*") value = "all";
  else if (typeof raw === "string") {
    value = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (Array.isArray(raw)) value = raw.filter(Boolean);
  else value = [];

  trustedProxiesCache = { stamp, value };
  return value;
}

/**
 * 🚀 Registry-based database driver pattern.
 * Provides a clean, extensible way to generate connection strings and handle DB specifics.
 */
interface DriverDefinition {
  protocol: string;
  buildConnectionString: (config: {
    host: string;
    port: number | string;
    user?: string;
    password?: string;
    name: string;
    type: string;
  }) => string;
}

const DATABASE_REGISTRY: Record<string, DriverDefinition> = {
  mongodb: {
    protocol: "mongodb",
    buildConnectionString: (c) => {
      const auth = c.user && c.user.trim() ? `${c.user}:${c.password}@` : "";
      const dbName = c.name.replace(/\.db$/, "").replace(/\./g, "_");
      const host = c.host === "localhost" ? "127.0.0.1" : c.host;
      const qs =
        host === "127.0.0.1" || host === "::1"
          ? "authSource=admin&directConnection=true"
          : "authSource=admin";
      return `mongodb://${auth}${host}:${c.port}/${dbName}?${qs}`;
    },
  },
  "mongodb+srv": {
    protocol: "mongodb+srv",
    buildConnectionString: (c) => {
      const auth = c.user ? `${c.user}:${c.password}@` : "";
      const dbName = c.name.replace(/\.db$/, "").replace(/\./g, "_");
      return `mongodb+srv://${auth}${c.host}/${dbName}?retryWrites=true&w=majority`;
    },
  },
  postgresql: {
    protocol: "postgresql",
    buildConnectionString: (c) => {
      const auth = c.user ? `${c.user}:${c.password}@` : "";
      const host = c.host === "localhost" ? "127.0.0.1" : c.host;
      return `postgresql://${auth}${host}:${c.port}/${c.name}`;
    },
  },
  mariadb: {
    protocol: "mysql",
    buildConnectionString: (c) => {
      const auth = c.user ? `${c.user}:${c.password}@` : "";
      const host = c.host === "localhost" ? "127.0.0.1" : c.host;
      return `mysql://${auth}${host}:${c.port}/${c.name}`;
    },
  },
  sqlite: {
    protocol: "file",
    buildConnectionString: (c) => resolveSqlitePath(c.host, c.name),
  },
};

/**
 * Registry-based connection string generation.
 * Avoids growing switch statements and improves extensibility.
 */
export function getDatabaseConnectionString(): string {
  if (connectionStringCache) return connectionStringCache;

  const config = getDatabaseConfig();
  if (!config) return "";

  let connStr: string;

  // If host is already a full connection string, use it
  if (config.host.includes("://")) {
    const hasDatabase = config.host.split("?")[0].split("/").length > 3;
    if (!hasDatabase && config.name) {
      const separator = config.host.includes("?") ? "?" : "/";
      if (separator === "?") {
        const [base, query] = config.host.split("?");
        connStr = `${base}/${config.name}?${query}`;
      } else {
        connStr = `${config.host}/${config.name}`;
      }
    } else {
      connStr = config.host;
    }
  } else {
    // Use the registry
    const driver = DATABASE_REGISTRY[config.type];
    if (!driver) {
      throw new Error(`[DB] No driver found in registry for type: ${config.type}`);
    }

    connStr = driver.buildConnectionString(config);
    logger.info(`[DB] Registry resolved database user: ${config.user || "default/empty"}`);
    const masked = connStr.includes("://") ? connStr.replace(/:([^@]+)@/, ":****@") : connStr;

    logger.info(`[DB] Registry resolved connection string: ${masked}`);
  }

  connectionStringCache = connStr;
  return connStr;
}

/**
 * Enhanced SQLite path resolver.
 * Distinguishes between directory paths and network addresses (IPs/localhost).
 *
 * Routing priority:
 * 1. Test harness (flag) or isolated-DB name → `config/test-database/`
 * 2. Explicit directory host (`/…`, `./…`, `D:\…`) → that directory
 * 3. Network address / default → `config/database/`
 */
export function resolveSqlitePath(host: string | undefined, name: string): string {
  // `.db` is as canonical as `.sqlite`: the wizard names the SQLite file
  // `sveltycms.db` by default and src/databases/sqlite/path-resolver.ts accepts
  // both extensions. Appending `.sqlite` to a `.db` name resolved the real file
  // to `sveltycms.db.sqlite`, so the setup probe reported the existing database
  // as missing and completing the wizard created a second, empty one.
  const finalName = /\.(sqlite|db)$/i.test(name) ? name : `${name}.sqlite`;

  // Test mode: use config/test-database/ to avoid clobbering dev DB.
  // The name check is the shared classifier also used by enforceTestSafety()
  // (test/bench/e2e/_functional, minus production-like names), so runtime
  // routing and the safety gate can never disagree on what a harness DB is.
  const isTest = isAutomatedTestHarness() || isIsolatedTestDbName(name);
  if (isTest) {
    // Static ESM imports — a bare `require("node:fs")` inside this try silently
    // threw in the esbuild-built background-worker bundle ("Dynamic require of
    // node:fs is not supported"), the catch fell through, and every worker
    // process wrote its DB to `config/database/` instead of the test folder.
    // The return below is OUTSIDE the try: mkdir failure (static import cannot
    // throw, but a read-only FS can) must never re-route the resolved path.
    try {
      mkdirSync(path.join(process.cwd(), "config", "test-database"), { recursive: true });
    } catch {
      // Best-effort: the directory may already exist on a read-only FS — the
      // path is still the correct one, and a connect failure will surface there.
    }
    return `config/test-database/${finalName}`;
  }

  // If host is an IP or localhost, it's NOT a directory for SQLite
  const isNetworkAddr =
    !host ||
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    /^(\d{1,3}\.){3}\d{1,3}$/.test(host);

  if (isNetworkAddr) {
    return `config/database/${finalName}`;
  }

  // If it clearly looks like a path, use it as a directory
  const hostStr = host!;
  const isPath =
    hostStr.startsWith("/") ||
    hostStr.startsWith("./") ||
    hostStr.startsWith("../") ||
    hostStr.includes("/") ||
    hostStr.includes("\\") ||
    /^[a-zA-Z]:/.test(hostStr); // Windows drive letter

  if (isPath) {
    const p = hostStr.endsWith("/") || hostStr.endsWith("\\") ? hostStr : `${hostStr}/`;
    return `${p}${finalName}`;
  }

  // Fallback to default directory
  return `config/database/${finalName}`;
}

export function clearPrivateConfigCache(keepPrivateEnv = false) {
  logger.debug("Clearing private config cache", { keepPrivateEnv });
  if (!keepPrivateEnv) {
    privateEnv = null;
    loadPromise = null;
    configStamp++;
  }
  dbConfigCache = null;
  connectionStringCache = null;
  dbPoolerConfigCache = null;
  trustedProxiesCache = null;
}

if (import.meta.hot) {
  import.meta.hot.accept(() => {
    logger.info("🔥 HMR: Reloading private configuration");
    clearPrivateConfigCache();
    loadPrivateConfig(true).catch((err) => {
      logger.error("HMR Config Reload Failed:", err);
    });
  });
}
