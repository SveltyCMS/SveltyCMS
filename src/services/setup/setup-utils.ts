/**
 * @file src/services/setup/setup-utils.ts
 * @description Core utility functions for the setup process, including database connection helpers,
 * adapter factories, and validation logic.
 *
 * This file is part of the SveltyCMS setup wizard and handles low-level setup operations
 * such as building connection strings and initializing database adapters during the setup phase.
 */

import type { IDBAdapter } from "@src/databases/db-interface";
import type { DatabaseConfig } from "@src/databases/schemas";
import { logger } from "@utils/logger";
import { generateUUID } from "@utils/native-utils";
import { getHardwareProfile } from "@utils/hardware-profile";
import { resolveSqlitePath } from "@src/databases/config-state";

/**
 * Normalize a wizard-supplied production URL to a bare `scheme://host[:port]`
 * origin, or return `null` when the value is not a usable http(s) URL.
 *
 * Setup seeds `HOST_PROD` with a placeholder (`https://sveltycms.com`) that must
 * never survive into the live installation — the operator's real origin is what
 * emails, OAuth redirects and live-preview origins resolve against. This helper
 * is the one gate that decides whether a value is worth persisting, so a
 * malformed/empty entry falls back to leaving the placeholder untouched instead
 * of activating a vendor URL.
 */
export function normalizeProductionUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const candidate = raw.trim();
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * Database connection string builder for supported database types.
 * Currently supports: MongoDB (standard and Atlas SRV), MariaDB
 * Future support planned: PostgreSQL
 */
export function buildDatabaseConnectionString(config: DatabaseConfig): string {
  // Validate config
  switch (config.type) {
    case "mongodb":
    case "mongodb+srv": {
      const isSrv = config.type === "mongodb+srv";
      const protocol = isSrv ? "mongodb+srv" : "mongodb";
      const port = isSrv || !config.port ? "" : `:${config.port}`;

      // Check if username is provided
      const user = config.user
        ? `${encodeURIComponent(config.user)}${config.password ? `:${encodeURIComponent(config.password)}` : ""}@`
        : "";

      let queryParams = "";
      if (isSrv) {
        queryParams = "?retryWrites=true&w=majority";
      }

      // Logging happens in getSetupDatabaseAdapter with correlationId
      return `${protocol}://${user}${config.host}${port}/${config.name}${queryParams}`;
    }
    case "mariadb": {
      // MariaDB connection string
      const port = config.port ? `:${config.port}` : ":3306";
      const hasCredentials = config.user && config.password;
      const user = hasCredentials
        ? `${encodeURIComponent(config.user!)}:${encodeURIComponent(config.password!)}@`
        : "";

      return `mysql://${user}${config.host}${port}/${config.name}`;
    }
    case "postgresql": {
      // PostgreSQL connection string
      const port = config.port ? `:${config.port}` : ":5432";
      const hasCredentials = config.user && config.password;
      const user = hasCredentials
        ? `${encodeURIComponent(config.user!)}:${encodeURIComponent(config.password!)}@`
        : "";

      return `postgresql://${user}${config.host}${port}/${config.name}`;
    }
    case "sqlite": {
      return resolveSqlitePath(config.host, config.name);
    }
    default: {
      // TypeScript ensures exhaustive checking - this should never be reached
      // but provides a helpful message if the schema is extended without updating this function
      const EXHAUSTIVE_CHECK: never = config.type;
      throw new Error(`Unsupported database type: ${EXHAUSTIVE_CHECK}`);
    }
  }
}

/**
 * A centralized factory function to get a temporary, connected database adapter
 * for setup operations. This is the core of the refactor.
 */

export async function getSetupDatabaseAdapter(
  config: DatabaseConfig,
  options: {
    createIfMissing?: boolean;
    skipModuleInit?: boolean;
    /** Connectivity probe: skip connect-time schema bootstrap (CREATE TABLE …). */
    readOnlyProbe?: boolean;
  } = {},
): Promise<{
  dbAdapter: IDBAdapter;
  connectionString: string;
}> {
  const correlationId = generateUUID();

  // Relational adapters run `bootstrapSystemSchema()` on connect (CREATE TABLE
  // IF NOT EXISTS …). A probe must not provision anything — the wizard's explicit
  // Next/Complete step owns that write — so pass the opt-out through.
  //
  // `preferTcp` is the wizard contract: the probe must exercise the host and
  // credentials the operator typed. Auto-detecting a same-host Unix socket made
  // "Test Connection" succeed with a wrong user/password (the socket is trusted
  // in the CI Postgres image), so the setup probe never switches transport.
  const connectOptions = options.readOnlyProbe
    ? { skipSchemaBootstrap: true, preferTcp: true }
    : undefined;

  logger.info(`🔌 Connecting to ${config.type}...`);
  const connectionString = buildDatabaseConnectionString(config);

  let dbAdapter: IDBAdapter | undefined;

  try {
    switch (config.type) {
      case "mongodb":
      case "mongodb+srv": {
        const { MongoDBAdapter } = await import("@src/databases/mongodb/mongo-db-adapter");
        dbAdapter = new MongoDBAdapter() as unknown as IDBAdapter;

        if (process.env.TEST_MODE === "true" && config.host === "mock-host") {
          logger.info("🛠️ Mocking MongoDB connection for setup in TEST_MODE");
          dbAdapter.connect = async () => ({ success: true, data: undefined });
          dbAdapter.auth.setupAuthModels = async () => {};
        } else {
          const connectionOptions: Record<string, unknown> = {
            serverSelectionTimeoutMS: 15_000,
            socketTimeoutMS: 45_000,
            // 🧠 HARDWARE-ADAPTIVE: temporary setup probe — same pool default as
            // the runtime adapters so a weak VPS doesn't hold 50 sockets open.
            maxPoolSize: getHardwareProfile().dbPoolSize,
            retryWrites: true,
            dbName: config.name,
          };
          if (config.user) {
            connectionOptions.user = config.user;
            if (config.password) connectionOptions.pass = config.password;
          }

          const connectResult = await dbAdapter.connect(connectionString, connectionOptions);
          if (!connectResult.success) {
            throw new Error(`Database connection failed: ${connectResult.error.message}`);
          }

          // Auth verification probe
          try {
            const mongoAdapter = dbAdapter as {
              connection?: {
                db?: {
                  admin: () => {
                    listDatabases: () => Promise<{ databases: Array<{ name: string }> }>;
                  };
                };
              };
            };
            if (mongoAdapter.connection?.db) {
              const admin = mongoAdapter.connection.db.admin();
              const dbs = await admin.listDatabases();
              const existingDb = dbs.databases.find(
                (d: { name: string }) =>
                  d.name.toLowerCase() === config.name.toLowerCase() && d.name !== config.name,
              );
              if (existingDb) {
                throw new Error(
                  `db already exists with different case already have: [${existingDb.name}] trying to create [${config.name}]`,
                );
              }
            }
            await dbAdapter.crud.count("system_content_structure", {});
          } catch (probeErr) {
            const probeMsg = probeErr instanceof Error ? probeErr.message : String(probeErr);
            if (probeMsg.includes("already exists with different case")) throw probeErr;
            logger.warn(`⚠️ Auth probe warning (non-fatal if DB is empty): ${probeMsg}`);
            if (
              probeMsg.toLowerCase().includes("authentication") ||
              probeMsg.toLowerCase().includes("unauthorized")
            ) {
              throw new Error(`Authentication failed: ${probeMsg}`);
            }
          }
        }
        break;
      }
      case "mariadb": {
        const { MariaDBAdapter } = await import("@src/databases/mariadb/mariadb-adapter");
        dbAdapter = new MariaDBAdapter() as unknown as IDBAdapter;

        if (process.env.TEST_MODE === "true" && config.host === "mock-host") {
          logger.info("🛠️ Mocking MariaDB connection for setup in TEST_MODE");
          dbAdapter.connect = async () => ({ success: true, data: undefined });
          dbAdapter.auth.setupAuthModels = async () => {};
        } else {
          const connectResult = await dbAdapter.connect(connectionString, connectOptions);
          if (!connectResult.success) {
            throw new Error(`Database connection failed: ${connectResult.error?.message}`);
          }
        }
        break;
      }
      case "postgresql": {
        const { PostgreSQLAdapter } = await import("@src/databases/postgresql/postgres-adapter");
        dbAdapter = new PostgreSQLAdapter() as unknown as IDBAdapter;

        if (process.env.TEST_MODE === "true" && config.host === "mock-host") {
          logger.info("🛠️ Mocking PostgreSQL connection for setup in TEST_MODE");
          dbAdapter.connect = async () => ({ success: true, data: undefined });
          dbAdapter.auth = { setupAuthModels: async () => {} } as unknown as typeof dbAdapter.auth;
        } else {
          const connectResult = await dbAdapter.connect(connectionString, connectOptions);
          if (!connectResult.success) {
            throw new Error(`Database connection failed: ${connectResult.error?.message}`);
          }
        }
        break;
      }
      case "sqlite": {
        if (process.env.TEST_MODE === "true" && config.host === "mock-host") {
          logger.info("🛠️ Mocking SQLite connection for setup in TEST_MODE");
          dbAdapter = {
            connect: async () => ({ success: true, data: undefined }),
            auth: { setupAuthModels: async () => {} },
          } as unknown as IDBAdapter;
        } else {
          const [{ existsSync, mkdirSync }, { dirname }] = await Promise.all([
            import("node:fs"),
            import("node:path"),
          ]);
          if (!existsSync(connectionString) && !options.createIfMissing) {
            throw new Error(`SQLite database file "${connectionString}" does not exist.`);
          }
          // Ensure parent directory exists so SQLite can create the file
          mkdirSync(dirname(connectionString), { recursive: true });
          const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
          dbAdapter = new SQLiteAdapter() as unknown as IDBAdapter;
          const connectResult = await dbAdapter.connect(connectionString);
          if (!connectResult.success) {
            throw new Error(connectResult.error?.message);
          }
        }
        break;
      }
      default: {
        const EXHAUSTIVE_CHECK: never = config.type;
        throw new Error(`Database type '${EXHAUSTIVE_CHECK}' is not supported.`);
      }
    }

    logger.info(`✅ Database connected: ${config.type}`);

    // Initialize all database modules (skip during connection test to avoid
    // populating the DB before isEmpty() check)
    if (!options.skipModuleInit) {
      if (dbAdapter.ensureAuth) {
        logger.info("🛠️ Step 1: Initializing Auth module...");
        await dbAdapter.ensureAuth();
      }
      if (dbAdapter.ensureSystem) {
        logger.info("🛠️ Step 2: Initializing System module...");
        await dbAdapter.ensureSystem();
      }
      if (dbAdapter.ensureCollections) {
        logger.info("🛠️ Step 3: Initializing Collections module...");
        await dbAdapter.ensureCollections();
      }
      if (dbAdapter.ensureContent) {
        logger.info("🛠️ Step 4: Initializing Content module...");
        await dbAdapter.ensureContent();
      }
      if (dbAdapter.auth?.setupAuthModels) {
        await dbAdapter.auth.setupAuthModels();
      }
    }

    return { dbAdapter: dbAdapter!, connectionString };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error(`getSetupDatabaseAdapter failed: ${errMsg}`, {
      correlationId,
    });
    if (dbAdapter)
      await dbAdapter.disconnect().catch(() => {
        logger.debug("DB adapter disconnect failed during setup error");
      });
    throw new Error(`Module initialization failed: ${errMsg}`);
  }
}

/** node-redis answers this when the server needs a password and none was sent. */
const REDIS_AUTH_REQUIRED_RE =
  /NOAUTH|Authentication required|HELLO must be called with the client already authenticated/i;

/**
 * Translates a raw node-redis error into a message a wizard user can act on.
 * The connection test returned the driver text verbatim
 * ("NOAUTH HELLO must be called with the client already authenticated..."),
 * which names neither the cause nor the fix.
 */
export function describeRedisError(message: string): string {
  if (/WRONGPASS|invalid (?:username|password)|AUTH failed/i.test(message)) {
    return "Redis rejected the password - check the password configured in redis.conf.";
  }
  if (/no password is set|without any password configured/i.test(message)) {
    return "Redis answers without a password - clear the password field.";
  }
  if (REDIS_AUTH_REQUIRED_RE.test(message)) {
    return "Redis requires a password - enter the password configured in redis.conf (requirepass).";
  }
  if (/ECONNREFUSED|Connection refused/i.test(message)) {
    return "No Redis server is listening on that host and port.";
  }
  if (/ETIMEDOUT|timed out|timeout/i.test(message)) {
    return "Redis did not answer in time - check host, port and firewall.";
  }
  return message;
}

/**
 * Probes for a local Redis server on port 6379.
 * Used to suggest performance optimizations to the user during setup.
 */
export async function checkRedis(): Promise<boolean> {
  // Closed on every exit path: a failed probe must not leave a live client or a
  // reconnect timer behind (same contract as testRedisConnection).
  let client: { destroy: () => void } | undefined;
  try {
    // Cold path: the probe runs once in the setup wizard. Loading node-redis
    // here keeps it out of the module graph the setup page hydrates with.
    const { createClient } = await import("redis");
    const c = createClient({
      socket: {
        host: "localhost",
        port: 6379,
        connectTimeout: 1000,
        // Single attempt - the default strategy retries forever and would leave the
        // wizard waiting whenever no Redis is listening.
        reconnectStrategy: false,
      },
    });
    client = c;
    // node-redis emits socket failures as an "error" event; without a listener that
    // is a process-level throw.
    c.on("error", (err: Error) => {
      logger.debug(`[Setup] Local Redis probe socket error: ${err.message}`);
    });

    await c.connect();
    await c.ping();
    logger.info("🚀 Local Redis detected during setup probe");
    return true;
  } catch (err) {
    // A password-protected server (requirepass) answers NOAUTH: it IS a local
    // Redis and worth suggesting - the user only has to supply the password.
    if (err instanceof Error && REDIS_AUTH_REQUIRED_RE.test(err.message)) {
      logger.info("🚀 Local Redis detected during setup probe (password required)");
      return true;
    }
    // Redis not available - silent failure, it's just a probe
    return false;
  } finally {
    try {
      client?.destroy();
    } catch {
      // destroy() is safe on a closed client; never mask the probe result.
    }
  }
}
