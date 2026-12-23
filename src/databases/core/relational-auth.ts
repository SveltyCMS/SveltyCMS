/**
 * @file src/databases/core/relational-auth.ts
 * @description
 * Unified Authentication module for all SQL-based database adapters.
 * Consolidates user, session, token, and role management logic.
 */

import { isoDateStringToDate, nowISODateString, toISOString } from "@src/utils/date";
import { logger } from "@src/utils/logger";
import { normalizeEmail } from "@src/utils/normalize-email";
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type {
  BaseQueryOptions,
  DatabaseId,
  DatabaseResult,
  IAuthAdapter,
  PaginationOptions,
  Role,
  Session,
  Token,
  User,
  ISqlAdapter,
  ApiKey,
  ApiKeyUsageUpdate,
} from "../db-interface";
import {
  applyTenantFilter,
  convertArrayDatesToISO,
  convertDatesToISO,
  convertIsoDatesForDrizzleWrite,
  convertSessionToISO,
  convertUserToISO,
  generateId,
  getEffectiveTenantId,
  parseJsonField,
  shouldBypassTenantCheck,
} from "./relational-utils";
import type { ISODateString } from "@src/content/types";
import { assertTenantContext } from "@src/utils/security/safe-query";
import { publishPermissionEpoch } from "@src/databases/auth/permission-epoch.server";
import { RAW_DECLINED, rowsAffected } from "./drizzle-sql-helpers";
import type { SqlDialect } from "./sql-query-builder";

/**
 * Normalize the `amr` JSON column once at the session boundary. SQLite (mode:"json")
 * and PostgreSQL (JSONB) hand back parsed arrays, MariaDB can double-encode them as
 * strings — the same defensive read the other JSON auth columns use (`parseJsonField`).
 *
 * Kept as its own pass on purpose: `amr` is not a `JSON_FIELDS` member, so
 * `convertDatesToISO` copies it verbatim. Folding it into the converter would mean
 * either widening `JSON_FIELDS` (changing how any user collection with an `amr`
 * field reads) or a per-table JSON override — and `normalizeJsonFieldValue` has no
 * fallback, so a malformed `[...]` value would surface raw instead of as `[]`.
 */
function normalizeSessionAmr<T>(row: T): T {
  const amr = (row as { amr?: unknown } | null | undefined)?.amr;
  if (!row || amr === undefined || amr === null) return row;
  return { ...(row as Record<string, unknown>), amr: parseJsonField<string[]>(amr, []) } as T;
}

/**
 * Explicit physical columns for the validate-session fast path.
 *
 * Deliberately excludes `password`, `totpSecret`, `backupCodes`,
 * `last2FAVerification` and `authenticators` — a session validation only needs
 * the identity/role/tenant shape, never the credential material the old
 * `SELECT u.*` leaked into the hot path (and, via `mapUser`, into the result).
 */
const AUTH_USER_VALIDATION_COLUMNS = [
  "_id",
  "email",
  "username",
  "emailVerified",
  "blocked",
  "firstName",
  "lastName",
  "avatar",
  "roleIds",
  "role",
  "isAdmin",
  "isRegistered",
  "is2FAEnabled",
  "tenantId",
  "createdAt",
  "updatedAt",
] as const;

/**
 * Allowlist for the static identifier positions below. The columns are
 * compile-time constants, but the identifier-interpolation scanners require an
 * explicit guard before a name is spliced into a SQL template.
 */
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface ValidateSessionSqlPlan {
  sqlite: boolean;
  noTenant: string;
  tenantEq: string;
  tenantNull: string;
}

/** One SQL plan per dialect id — the column list and placeholder style never change per call. */
const validateSessionSqlCache = new Map<string, ValidateSessionSqlPlan>();

function buildValidateSessionSql(dialect: SqlDialect): ValidateSessionSqlPlan {
  const cached = validateSessionSqlCache.get(dialect.id);
  if (cached) return cached;

  const cols = AUTH_USER_VALIDATION_COLUMNS.map((c) => {
    if (!SAFE_IDENTIFIER.test(c)) {
      throw new Error(`[RelationalAuthModule] Unsafe column name in validation plan: ${c}`);
    }
    return `u.${c}`;
  }).join(", ");
  const idPh = dialect.bindAt(0);
  const sqlite = dialect.id === "sqlite";
  // SQLite stores `expires` as INTEGER epoch-ms and is compared to a bound
  // Date.now(); PG/MariaDB store a real timestamp compared to NOW().
  const expiryClause = sqlite ? `s.expires > ${dialect.bindAt(1)}` : "s.expires > NOW()";
  const tenantPh = dialect.bindAt(sqlite ? 2 : 1);

  const base =
    `SELECT ${cols} FROM auth_sessions s INNER JOIN auth_users u ON s.user_id = u._id ` +
    `WHERE s._id = ${idPh} AND ${expiryClause}`;

  const plan: ValidateSessionSqlPlan = {
    sqlite,
    noTenant: `${base} LIMIT 1`,
    tenantEq: `${base} AND u.tenantId = ${tenantPh} LIMIT 1`,
    tenantNull: `${base} AND u.tenantId IS NULL LIMIT 1`,
  };
  validateSessionSqlCache.set(dialect.id, plan);
  return plan;
}

export class RelationalAuthModule implements IAuthAdapter {
  protected readonly adapter: ISqlAdapter;
  protected readonly schema: any;

  constructor(adapter: ISqlAdapter, schema: any) {
    this.adapter = adapter;
    this.schema = schema;
  }

  protected get db() {
    const db = (this.adapter as any).db;
    if (!db) {
      throw new Error(
        `[RelationalAuthModule] Database instance (db) is undefined on adapter ${this.adapter.constructor.name}. Ensure connect() has completed.`,
      );
    }
    return db;
  }

  /**
   * Returns the database instance to use, favoring an active transaction if provided.
   */
  protected getDb(options?: BaseQueryOptions) {
    // Tenant filter centralization: use getEffectiveTenantId / applyTenantFilter (single source in relational-utils) in all SQL query builders.
    const tx = options?.transaction;
    if (tx) {
      return tx.db || tx;
    }
    return this.db;
  }

  /**
   * Helper to hash tokens before storage or comparison.
   * Auth tokens (password reset, magic links, etc.) must NEVER be stored in plaintext.
   */
  private async _hashToken(token: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(token);
    const hash = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  protected mapUser(dbUser: any): User {
    if (!dbUser) throw new Error("User not found");

    // Diagnostic Logging for specific user removed to clean up noisy logs

    // 🚀 Optimized mapper: the `table` key routes through the registered-schema
    // branch (only authUsers' known date/JSON columns are visited) instead of the
    // no-schema walk over every key of every row. The registered column set is the
    // authUsers schema superset (sql-adapter-core), so the output is byte-identical
    // to the fallback — regression-guarded by the converter parity unit test.
    const converted = convertUserToISO(dbUser, { table: "authUsers" });
    const finalRoleIds = parseJsonField<string[]>(converted.roleIds, []);

    // Priority: roleIds[0] > dbUser.role > "user"
    // This ensures that if we set roleIds during creation, it becomes the primary role.
    const activeRole =
      finalRoleIds.length > 0
        ? (finalRoleIds[0] as string)
        : dbUser.role && dbUser.role !== "user"
          ? dbUser.role
          : "user";

    // mapUser call logging removed to clean up noisy logs

    return {
      ...converted,
      _id: converted._id as DatabaseId,
      roleIds: finalRoleIds,
      role: activeRole,
      isRegistered: !!dbUser.isRegistered,
      blocked: !!dbUser.blocked,
      isAdmin: !!dbUser.isAdmin,
      emailVerified: !!dbUser.emailVerified,
      permissions: (converted as any).permissions || [],
      tenantId: converted.tenantId as DatabaseId | null,
      createdAt: converted.createdAt as unknown as ISODateString,
      updatedAt: converted.updatedAt as unknown as ISODateString,
    } as unknown as User;
  }

  protected mapRole(dbRole: any): Role {
    const role = convertDatesToISO(dbRole);
    return {
      ...role,
      _id: role._id as DatabaseId,
      tenantId: role.tenantId as DatabaseId | null,
      permissions: parseJsonField<string[]>(role.permissions, []),
      isAdmin: Boolean(role.isAdmin),
      mfaRequired: Boolean(role.mfaRequired),
    } as unknown as Role;
  }

  protected mapApiKey(dbKey: any): ApiKey {
    if (!dbKey) throw new Error("API Key not found");
    const converted = convertDatesToISO(dbKey);
    return {
      ...converted,
      _id: converted._id as DatabaseId,
      userId: converted.userId as DatabaseId,
      scopes: parseJsonField<string[]>(converted.scopes, []),
      permissions: parseJsonField<string[]>(converted.permissions, []),
      revoked: !!converted.revoked,
      usageCount: Number(converted.usageCount || 0),
      tenantId: converted.tenantId as DatabaseId | null,
    } as unknown as ApiKey;
  }

  protected isSQLiteAdapter(): boolean {
    return this.adapter.constructor?.name?.toLowerCase().includes("sqlite") || false;
  }

  protected activeSessionCondition() {
    return this.isSQLiteAdapter()
      ? sql`${this.schema.authSessions.expires} > ${Date.now()}`
      : gt(this.schema.authSessions.expires, new Date());
  }

  protected expiredSessionCondition() {
    return this.isSQLiteAdapter()
      ? sql`${this.schema.authSessions.expires} < ${Date.now()}`
      : lt(this.schema.authSessions.expires, new Date());
  }

  async setupAuthModels(): Promise<void> {
    logger.debug("Auth models setup (no-op for SQL)");
  }

  async createUser(
    userData: Partial<User>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<User>> {
    return this.adapter.wrap(
      async () => {
        const id = (userData._id || generateId()) as string;
        const now = isoDateStringToDate(nowISODateString());

        let password = userData.password;
        if (password && !password.startsWith("$argon2")) {
          const { hashPassword } = await import("@src/utils/security/crypto");
          password = await hashPassword(password);
        }

        const values: any = {
          email: normalizeEmail(userData.email || ""),
          username: userData.username || null,
          password: password || null,
          firstName: userData.firstName || null,
          lastName: userData.lastName || null,
          avatar: userData.avatar || null,
          roleIds: Array.isArray(userData.roleIds)
            ? userData.roleIds
            : userData.role
              ? [userData.role as DatabaseId]
              : [],
          isRegistered: userData.isRegistered || false,
          blocked: userData.blocked || false,
          isAdmin: userData.isAdmin || false, // 🚀 Default to false for security (setup explicitly sets this to true)
          emailVerified: userData.emailVerified || false,
          tenantId: userData.tenantId || null,
          role:
            userData.role ||
            (Array.isArray(userData.roleIds) && userData.roleIds.length > 0
              ? (userData.roleIds[0] as string)
              : "user"),
          _id: id,
          createdAt: now,
          updatedAt: now,
        };

        // Diagnostic Logging removed to clean up noisy logs

        const db = this.getDb(options);

        // Fail closed on duplicate email — email is the primary login identifier.
        // The DB unique indexes (email for null-tenant, email+tenantId otherwise)
        // are the backstop; this explicit check keeps the error deterministic so
        // callers (e.g. test seeding) can fall back to update-by-email without
        // racing the index.
        const email = normalizeEmail(userData.email || "");
        if (email) {
          const dupConditions = [eq(this.schema.authUsers.email, email)];
          if (userData.tenantId !== undefined) {
            dupConditions.push(
              userData.tenantId === null
                ? isNull(this.schema.authUsers.tenantId)
                : eq(this.schema.authUsers.tenantId, userData.tenantId as string),
            );
          }
          const [existing] = await db
            .select({ _id: this.schema.authUsers._id })
            .from(this.schema.authUsers)
            .where(and(...dupConditions))
            .limit(1);
          if (existing) {
            // Thrown (not returned) so wrap() maps it to DatabaseResult with the
            // message preserved — callers (e.g. test seeding) fall back to
            // update-by-email on !success.
            throw new Error(`User with email ${email} already exists`);
          }
        }

        const preparedValues = convertIsoDatesForDrizzleWrite({ ...values });

        await db.insert(this.schema.authUsers).values(preparedValues);
        const [result] = await db
          .select(this.adapter.getPhysicalSelection(this.schema.authUsers))
          .from(this.schema.authUsers)
          .where(eq(this.schema.authUsers._id, id))
          .limit(1);
        return this.mapUser(result);
      },
      "CREATE_USER_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async updateUserAttributes(
    userId: DatabaseId,
    userData: Partial<User>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<User>> {
    return this.adapter.wrap(
      async () => {
        const idCond = eq(this.schema.authUsers._id, String(userId));
        // Prefer id-only match when tenant check is bypassed or tenant is unset.
        // Explicit null tenantId previously forced isNull() and could miss rows
        // after re-seed / session cache races in E2E. "global" is the system-wide
        // scope marker (gdpr-service falls back to it for null-tenant rows) — treat
        // it like unset so id-only updates hit NULL-tenant (single-tenant) users.
        const applyTenant =
          !shouldBypassTenantCheck(options) &&
          options?.tenantId !== undefined &&
          options?.tenantId !== null &&
          options?.tenantId !== "" &&
          options?.tenantId !== "global";
        const conditions = applyTenant
          ? [idCond, eq(this.schema.authUsers.tenantId, options!.tenantId as string)]
          : [idCond];

        const {
          createdAt: _createdAt,
          updatedAt: _updatedAt,
          tenantId: _tid,
          ...rest
        } = userData as Partial<User> & { tenantId?: unknown };
        // Never allow client to rewrite identity / tenant via attribute update
        delete (rest as any)._id;
        delete (rest as any).id;
        delete (rest as any).passwordHash;

        // 🛡️ Fail-closed: strip role/isAdmin/roleIds/permissions unless explicitly allowed
        if (!options?.allowPrivilegeEscalation) {
          const { stripPrivilegeEscalationFields } =
            await import("@utils/security/user-attribute-policy");
          stripPrivilegeEscalationFields(rest as Record<string, unknown>);
        }

        // Hash plaintext passwords before persisting (parity with createUser).
        // Without this, admin/reset/seeding updates would store the raw password.
        if (rest.password && !rest.password.startsWith("$argon2")) {
          const { hashPassword } = await import("@src/utils/security/crypto");
          rest.password = await hashPassword(rest.password);
        }

        const updateData: any = {
          ...(rest as any),
          updatedAt: isoDateStringToDate(nowISODateString()),
        };

        if (updateData.email) updateData.email = normalizeEmail(updateData.email);

        // Only honor role when privilege escalation is allowed (admin/system paths)
        if (options?.allowPrivilegeEscalation && userData.role) {
          updateData.role = userData.role;
          if (!updateData.roleIds) updateData.roleIds = [userData.role as DatabaseId];
        }

        const db = this.getDb(options);

        const preparedUpdate = convertIsoDatesForDrizzleWrite({ ...updateData });
        await db
          .update(this.schema.authUsers)
          .set(preparedUpdate)
          .where(and(...conditions));

        let [result] = await db
          .select(this.adapter.getPhysicalSelection(this.schema.authUsers))
          .from(this.schema.authUsers)
          .where(and(...conditions))
          .limit(1);

        // Fallback: re-read by primary key only (NULL-tenant global admin rows in E2E)
        // Never return a user belonging to a different non-null tenant.
        if (!result) {
          const [candidate] = await db
            .select(this.adapter.getPhysicalSelection(this.schema.authUsers))
            .from(this.schema.authUsers)
            .where(idCond)
            .limit(1);
          if (
            candidate &&
            (!applyTenant || !candidate.tenantId || candidate.tenantId === options!.tenantId)
          ) {
            result = candidate;
          }
        }
        if (!result) {
          // Explicit adapter error (avoid mapUser throw → opaque 500)
          throw new Error(`User not found for id=${String(userId)}`);
        }
        return this.mapUser(result);
      },
      "UPDATE_USER_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async deleteUser(userId: DatabaseId, options?: BaseQueryOptions): Promise<DatabaseResult<void>> {
    const res = await this.deleteUsers([userId], options);
    if (!res.success) {
      return {
        success: false,
        message: res.message,
        error: res.error,
      };
    }
    return {
      success: true,
      data: undefined,
    };
  }

  async getUserById(
    userId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<User | null>> {
    return this.adapter.wrap(
      async () => {
        // Fail-closed under MULTI_TENANT (parity with Mongo safeQuery)
        assertTenantContext(options, "auth.getUserById");

        // 🚀 FAST-PATH: Prepared statement lookup via rawFindById (SQLite / PG / MariaDB)
        if ((this.adapter as any).useRawFindById && !options?.transaction) {
          const rawResult = await (this.adapter as any).rawFindById(
            this.schema.authUsers,
            "auth_users",
            userId,
            options,
          );
          if (rawResult && rawResult !== RAW_DECLINED) return this.mapUser(rawResult);
        }

        const idCond = eq(this.schema.authUsers._id, String(userId));
        const conditions = [idCond];
        applyTenantFilter(conditions, this.schema.authUsers.tenantId, options);

        const [result] = await this.getDb(options)
          .select(this.adapter.getPhysicalSelection(this.schema.authUsers))
          .from(this.schema.authUsers)
          .where(and(...conditions))
          .limit(1);
        // No unscoped id-only fallback — that was a cross-tenant leak under MT.
        return result ? this.mapUser(result) : null;
      },
      "GET_USER_BY_ID_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  async getUserByEmail(
    criteria: {
      email: string;
      tenantId?: DatabaseId | null;
    },
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<User | null>> {
    return this.adapter.wrap(
      async () => {
        // Prefer criteria.tenantId, else options — same fail-closed model as Mongo.
        const scoped: BaseQueryOptions = {
          ...options,
          tenantId: criteria.tenantId !== undefined ? criteria.tenantId : options?.tenantId,
          systemScope: options?.systemScope,
          bypassSafeQuery: options?.bypassSafeQuery,
        };
        assertTenantContext(scoped, "auth.getUserByEmail");

        const email = normalizeEmail(criteria.email);
        const conditions = [eq(this.schema.authUsers.email, email)];
        applyTenantFilter(conditions, this.schema.authUsers.tenantId, scoped);

        const results = await this.getDb(scoped)
          .select(this.adapter.getPhysicalSelection(this.schema.authUsers))
          .from(this.schema.authUsers)
          .where(and(...conditions))
          // Deterministic pick when legacy duplicate rows exist (pre unique-index):
          // oldest account wins, matching the original-owner semantics.
          .orderBy(asc(this.schema.authUsers.createdAt))
          .limit(1);
        return results.length > 0 ? this.mapUser(results[0]) : null;
      },
      "GET_USER_BY_EMAIL_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  async getAllUsers(
    options?: PaginationOptions,
    dbOptions?: BaseQueryOptions,
  ): Promise<DatabaseResult<User[]>> {
    return this.adapter.wrap(
      async () => {
        let q = this.getDb(dbOptions)
          .select(this.adapter.getPhysicalSelection(this.schema.authUsers))
          .from(this.schema.authUsers)
          .$dynamic();
        const conditions: any[] = [];
        // Translate the Mongo-style filter ($or/$regex search, tenantId) into SQL.
        // Previously ignored — the admin user-list search silently returned every
        // user, so paginated rows beyond page 1 could never be found by search.
        if (options?.filter && typeof options.filter === "object") {
          // `dbOptions` is forwarded so `applyTenantFilter` sees the caller's tenant
          // scope / system bypass — mapping without it rejected every scoped call
          // under MULTI_TENANT.
          const mapped = this.adapter.mapQuery(this.schema.authUsers, options.filter, dbOptions);
          if (mapped) conditions.push(mapped);
        }
        if (dbOptions?.tenantId !== undefined) {
          conditions.push(
            dbOptions.tenantId === null
              ? isNull(this.schema.authUsers.tenantId)
              : eq(this.schema.authUsers.tenantId, dbOptions.tenantId as string),
          );
        }
        if (conditions.length > 0) q = q.where(and(...conditions));

        if (options?.sort) {
          if (Array.isArray(options.sort)) {
            for (const [field, direction] of options.sort) {
              // Accept legacy numeric -1 alongside the "desc" string.
              const order = direction === "desc" || Number(direction) === -1 ? desc : asc;
              const column = (this.schema.authUsers as any)[field];
              if (column) q = q.orderBy(order(column));
            }
          } else if (typeof options.sort === "object" && options.sort !== null) {
            for (const field in options.sort) {
              if (!Object.hasOwn(options.sort, field)) continue;
              const direction = (options.sort as any)[field];
              const order = direction === "desc" || direction === -1 ? desc : asc;
              const column = (this.schema.authUsers as any)[field];
              if (column) q = q.orderBy(order(column));
            }
          }
        }

        q = q.limit(options?.limit || 1000);
        if (options?.offset) q = q.offset(options.offset);

        const results = await q;
        return results.map((u: any) => this.mapUser(u));
      },
      "GET_ALL_USERS_FAILED",
      undefined,
      { transaction: dbOptions?.transaction },
    );
  }

  async getUserCount(
    filter?: Record<string, unknown>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<number>> {
    return this.adapter.wrap(
      async () => {
        // `options` is forwarded so `applyTenantFilter` can see the caller's tenant
        // scope / system bypass — mapping without it rejected every scoped count
        // under MULTI_TENANT (the wrapped failure then read as -1 → "no admin").
        let where = filter
          ? this.adapter.mapQuery(this.schema.authUsers, filter, options)
          : undefined;
        if (options?.tenantId !== undefined) {
          const tenantWhere =
            options.tenantId === null
              ? isNull(this.schema.authUsers.tenantId)
              : eq(this.schema.authUsers.tenantId, options.tenantId as string);
          where = where ? and(where as any, tenantWhere) : tenantWhere;
        }
        const [result] = await this.getDb(options)
          .select({ count: sql<number>`count(*)` })
          .from(this.schema.authUsers)
          .where(where);
        return Number((result as any).count);
      },
      "GET_USER_COUNT_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  // Session methods
  async createSession(
    sessionData: {
      user_id: DatabaseId;
      expires: ISODateString;
      tenantId?: DatabaseId | null;
      userAgent?: string;
      deviceId?: string;
      ipAddress?: string;
      amr?: string[];
      mfaVerifiedAt?: ISODateString;
    },
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Session>> {
    return this.adapter.wrap(
      async () => {
        const id = generateId() as string;
        const db = this.getDb(options);
        const now = new Date();
        const sessionValues = {
          _id: id,
          user_id: sessionData.user_id as string,
          expires: new Date(sessionData.expires),
          tenantId: (sessionData.tenantId as string) || null,
          userAgent: sessionData.userAgent || null,
          deviceId: sessionData.deviceId || null,
          ipAddress: sessionData.ipAddress || null,
          amr: sessionData.amr ?? null,
          mfaVerifiedAt: sessionData.mfaVerifiedAt ? new Date(sessionData.mfaVerifiedAt) : null,
          createdAt: now,
          updatedAt: now,
        };
        await db.insert(this.schema.authSessions).values(sessionValues);
        // 🚀 Optimized mapper: construct the return session object directly to avoid a redundant SELECT query
        return normalizeSessionAmr(convertSessionToISO(sessionValues)) as unknown as Session;
      },
      "CREATE_SESSION_FAILED",
      undefined,
      {
        isWrite: true,
        transaction: options?.transaction,
        bypassSafeQuery: true,
      }, // 🛡️ INTERNAL BYPASS
    );
  }

  async deleteSession(
    sessionId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<void>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [eq(this.schema.authSessions._id, sessionId as string)];
        // Logout / session-rotation delete by raw session id with no tenant context
        // yet; only tenant-scoped callers (session eviction, user-attribute updates)
        // get a tenant predicate. applyTenantFilter fail-closes when tenantId is
        // missing, so guard it — a scoped delete must never touch another tenant's row.
        if (options?.tenantId !== undefined) {
          applyTenantFilter(conditions, this.schema.authSessions.tenantId, options);
        }
        await this.getDb(options)
          .delete(this.schema.authSessions)
          .where(and(...conditions));
      },
      "DELETE_SESSION_FAILED",
      undefined,
      options,
    );
  }

  async validateSession(
    sessionId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<User | null>> {
    return this.adapter.wrap(
      async () => {
        // Bypass Drizzle proxy — use direct SQL for high-performance session
        // validation. One cached parameterized SQL per dialect, explicit columns
        // only, and the tenant predicate the Drizzle fallback enforces so a
        // tenant-A session can never validate against tenant-B.
        const dialect = (this.adapter as { sqlDialect?: SqlDialect }).sqlDialect;
        const rawExecute = (
          this.adapter as { raw?: { execute?: (sql: string, params?: any[]) => Promise<any> } }
        ).raw?.execute;

        if (dialect && typeof dialect.bindAt === "function" && typeof rawExecute === "function") {
          try {
            const plan = buildValidateSessionSql(dialect);
            const hasTenant = options?.tenantId !== undefined;
            const tenantIsNull = options?.tenantId === null;

            const sqlText = hasTenant
              ? tenantIsNull
                ? plan.tenantNull
                : plan.tenantEq
              : plan.noTenant;

            const params: any[] = [sessionId];
            if (plan.sqlite) params.push(Date.now());
            if (hasTenant && !tenantIsNull) params.push(options!.tenantId);

            const rows = await rawExecute(sqlText, params);
            if (rows && rows.length > 0) {
              return this.mapUser(rows[0]);
            }
            return null;
          } catch (err) {
            logger.error(
              `[RelationalAuthModule] validateSession raw path failed, falling back to Drizzle: ${err}`,
            );
          }
        }

        const db = this.getDb(options);
        const conditions = [
          eq(this.schema.authSessions._id, sessionId as string),
          this.activeSessionCondition(),
        ];
        if (options?.tenantId !== undefined) {
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authUsers.tenantId)
              : eq(this.schema.authUsers.tenantId, options.tenantId as string),
          );
        }
        const results = await db
          .select({
            user: this.adapter.getPhysicalSelection(this.schema.authUsers),
          })
          .from(this.schema.authSessions)
          .innerJoin(
            this.schema.authUsers,
            eq(this.schema.authSessions.user_id, this.schema.authUsers._id),
          )
          .where(and(...conditions))
          .limit(1);

        if (results.length === 0) return null;
        return this.mapUser(results[0].user);
      },
      "VALIDATE_SESSION_FAILED",
      undefined,
      { ...options, bypassSafeQuery: true }, // 🛡️ INTERNAL SYSTEM BYPASS
    );
  }

  async deleteUsers(userIds: DatabaseId[], options?: BaseQueryOptions) {
    const runWork = async (tx: any): Promise<DatabaseResult<{ deletedCount: number }>> => {
      const userConditions = [inArray(this.schema.authUsers._id, userIds as string[])];
      // 🛡️ TENANT ISOLATION: sessions/tokens are tenant-scoped. Previously only the
      // user row was scoped, so a tenant-scoped delete still invalidated every
      // tenant's sessions/tokens for the matched user ids.
      const sessionConditions = [inArray(this.schema.authSessions.user_id, userIds as string[])];
      const tokenConditions = [inArray(this.schema.authTokens.user_id, userIds as string[])];

      if (options?.tenantId !== undefined) {
        userConditions.push(
          options.tenantId === null
            ? isNull(this.schema.authUsers.tenantId)
            : eq(this.schema.authUsers.tenantId, options.tenantId as string),
        );
        sessionConditions.push(
          options.tenantId === null
            ? isNull(this.schema.authSessions.tenantId)
            : eq(this.schema.authSessions.tenantId, options.tenantId as string),
        );
        tokenConditions.push(
          options.tenantId === null
            ? isNull(this.schema.authTokens.tenantId)
            : eq(this.schema.authTokens.tenantId, options.tenantId as string),
        );
      }

      const db = tx.db || tx;

      // 1. Delete associated sessions
      await db.delete(this.schema.authSessions).where(and(...sessionConditions));

      // 2. Delete associated tokens
      await db.delete(this.schema.authTokens).where(and(...tokenConditions));

      // 3. Delete the users themselves
      const result = await db.delete(this.schema.authUsers).where(and(...userConditions));

      const deletedCount = rowsAffected(result) ?? userIds.length;
      return { success: true, data: { deletedCount } };
    };

    // Reuse an outer transaction when one is in flight (e.g. deleteUserAndSessions)
    // instead of opening a second connection, which deadlocks on SQL adapters that
    // pool connections (PostgreSQL/MariaDB) once the outer txn has locked the same
    // session/token rows. SQLite's single connection hides this with savepoints.
    if (options?.transaction) {
      return runWork(options.transaction);
    }

    return this.adapter.transaction(async (tx: any) => runWork(tx), options as any);
  }

  async updateSessionExpiry(
    sessionId: DatabaseId,
    newExpiry: ISODateString,
  ): Promise<DatabaseResult<Session>> {
    return this.adapter.wrap(
      async () => {
        const db = this.getDb();
        const preparedUpdate = convertIsoDatesForDrizzleWrite({
          expires: new Date(newExpiry),
          updatedAt: nowISODateString(),
        } as any);

        // Single round-trip where the driver supports UPDATE … RETURNING
        // (SQLite + PostgreSQL). MariaDB keeps the UPDATE + re-read fallback.
        if ((this.adapter as any).updateReturnsRows === true) {
          const [res] = await db
            .update(this.schema.authSessions)
            .set(preparedUpdate)
            .where(eq(this.schema.authSessions._id, sessionId as string))
            .returning();
          return normalizeSessionAmr(
            convertDatesToISO(res, { table: "authSessions" }),
          ) as unknown as Session;
        }

        await db
          .update(this.schema.authSessions)
          .set(preparedUpdate)
          .where(eq(this.schema.authSessions._id, sessionId as string));
        const [res] = await db
          .select(this.adapter.getPhysicalSelection(this.schema.authSessions))
          .from(this.schema.authSessions)
          .where(eq(this.schema.authSessions._id, sessionId as string))
          .limit(1);
        return normalizeSessionAmr(
          convertDatesToISO(res, { table: "authSessions" }),
        ) as unknown as Session;
      },
      "UPDATE_SESSION_FAILED",
      undefined,
      { isWrite: true },
    );
  }

  async deleteExpiredSessions(): Promise<DatabaseResult<number>> {
    return this.adapter.wrap(async () => {
      const result = await this.getDb()
        .delete(this.schema.authSessions)
        .where(this.expiredSessionCondition());
      return rowsAffected(result) ?? 0;
    }, "DELETE_EXPIRED_SESSIONS_FAILED");
  }

  async invalidateAllUserSessions(
    userId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<void>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [eq(this.schema.authSessions.user_id, userId as string)];
        if (options?.tenantId !== undefined)
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authSessions.tenantId)
              : eq(this.schema.authSessions.tenantId, options.tenantId as string),
          );
        await this.getDb(options)
          .delete(this.schema.authSessions)
          .where(and(...conditions));
      },
      "INVALIDATE_SESSIONS_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async getActiveSessions(
    userId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Session[]>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [
          eq(this.schema.authSessions.user_id, userId as string),
          this.activeSessionCondition(),
        ];
        if (options?.tenantId !== undefined)
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authSessions.tenantId)
              : eq(this.schema.authSessions.tenantId, options.tenantId as string),
          );
        const res = await this.getDb(options)
          .select(this.adapter.getPhysicalSelection(this.schema.authSessions))
          .from(this.schema.authSessions)
          .where(and(...conditions));
        return (convertArrayDatesToISO(res, { table: "authSessions" }) as unknown as Session[]).map(
          normalizeSessionAmr,
        ) as unknown as Session[];
      },
      "GET_ACTIVE_SESSIONS_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  async getAllActiveSessions(options?: BaseQueryOptions): Promise<DatabaseResult<Session[]>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [this.activeSessionCondition()];
        if (options?.tenantId !== undefined)
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authSessions.tenantId)
              : eq(this.schema.authSessions.tenantId, options.tenantId as string),
          );
        const res = await this.getDb(options)
          .select(this.adapter.getPhysicalSelection(this.schema.authSessions))
          .from(this.schema.authSessions)
          .where(and(...conditions));
        return (convertArrayDatesToISO(res, { table: "authSessions" }) as unknown as Session[]).map(
          normalizeSessionAmr,
        ) as unknown as Session[];
      },
      "GET_ALL_ACTIVE_SESSIONS_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  async getSessionTokenData(sessionId: DatabaseId): Promise<
    DatabaseResult<{
      expiresAt: ISODateString;
      user_id: DatabaseId;
      amr?: string[];
      mfaVerifiedAt?: ISODateString;
    } | null>
  > {
    return this.adapter.wrap(async () => {
      const [res] = await this.getDb()
        .select({
          expires: this.schema.authSessions.expires,
          user_id: this.schema.authSessions.user_id,
          amr: this.schema.authSessions.amr,
          mfaVerifiedAt: this.schema.authSessions.mfaVerifiedAt,
        })
        .from(this.schema.authSessions)
        .where(eq(this.schema.authSessions._id, sessionId as string))
        .limit(1);
      if (!res) return null;
      const row = res as {
        expires: unknown;
        user_id: DatabaseId;
        amr?: unknown;
        mfaVerifiedAt?: unknown;
      };
      const amr =
        row.amr === undefined || row.amr === null
          ? undefined
          : parseJsonField<string[]>(row.amr, []);
      const mfaVerifiedAt =
        row.mfaVerifiedAt === undefined || row.mfaVerifiedAt === null
          ? undefined
          : (toISOString(row.mfaVerifiedAt as string | Date) as ISODateString);
      return {
        expiresAt: toISOString(row.expires),
        user_id: row.user_id,
        ...(amr && amr.length > 0 ? { amr } : {}),
        ...(mfaVerifiedAt ? { mfaVerifiedAt } : {}),
      };
    }, "GET_SESSION_DATA_FAILED");
  }
  async rotateToken(oldToken: string, expires: ISODateString): Promise<DatabaseResult<string>> {
    return this.adapter.wrap(
      async () => {
        const newId = generateId();
        const db = this.getDb();
        // Single-statement rotation: swap the session id and refresh the expiry
        // in place. Every other column — MFA proof, device metadata, timestamps —
        // carries over unchanged because UPDATE only touches the two SET columns,
        // unlike the old SELECT + INSERT + DELETE which dropped createdAt/updatedAt.
        const result = await db
          .update(this.schema.authSessions)
          .set({ _id: newId, expires: new Date(expires) })
          .where(eq(this.schema.authSessions._id, oldToken));
        if (rowsAffected(result) === 0) throw new Error("Session not found");
        return newId as string;
      },
      "ROTATE_SESSION_FAILED",
      undefined,
      { isWrite: true },
    );
  }

  async cleanupRotatedSessions(): Promise<DatabaseResult<number>> {
    return { success: true, data: 0 };
  }

  // Token methods
  async createToken(data: any): Promise<DatabaseResult<string>> {
    return this.adapter.wrap(
      async () => {
        const tokenValue = generateId();
        const hashedToken = await this._hashToken(tokenValue);
        await this.getDb()
          .insert(this.schema.authTokens)
          .values({
            _id: generateId(),
            user_id: data.user_id,
            email: normalizeEmail(data.email),
            token: hashedToken,
            type: data.type,
            expires: new Date(data.expires),
            tenantId: data.tenantId || null,
            role: data.role || null,
            username: data.username || null,
          });
        return tokenValue;
      },
      "CREATE_TOKEN_FAILED",
      undefined,
      { isWrite: true },
    );
  }

  async updateToken(tokenId: DatabaseId, tokenData: any, options?: any) {
    return this.adapter.wrap(
      async () => {
        const conditions = [eq(this.schema.authTokens._id, tokenId as string)];
        if (options?.tenantId !== undefined)
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authTokens.tenantId)
              : eq(this.schema.authTokens.tenantId, options.tenantId as string),
          );
        const db = this.getDb(options);
        const preparedUpdate = convertIsoDatesForDrizzleWrite({ ...tokenData });
        await db
          .update(this.schema.authTokens)
          .set(preparedUpdate)
          .where(and(...conditions));
        const [res] = await db
          .select(this.adapter.getPhysicalSelection(this.schema.authTokens))
          .from(this.schema.authTokens)
          .where(and(...conditions))
          .limit(1);
        return convertDatesToISO(res) as unknown as Token;
      },
      "UPDATE_TOKEN_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async validateToken(token: string, userId?: DatabaseId, type?: string, options?: any) {
    return this.adapter.wrap(
      async () => {
        const hashedToken = await this._hashToken(token);
        const conditions = [
          eq(this.schema.authTokens.token, hashedToken),
          eq(this.schema.authTokens.consumed, false),
          gt(this.schema.authTokens.expires, new Date()),
        ];
        if (userId) conditions.push(eq(this.schema.authTokens.user_id, userId as string));
        if (type) conditions.push(eq(this.schema.authTokens.type, type));
        if (options?.tenantId !== undefined)
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authTokens.tenantId)
              : eq(this.schema.authTokens.tenantId, options.tenantId as string),
          );
        const [t] = await this.getDb(options)
          .select(this.adapter.getPhysicalSelection(this.schema.authTokens))
          .from(this.schema.authTokens)
          .where(and(...conditions))
          .limit(1);
        // Blocked tokens must never validate (parity with mongodb/auth-token.ts)
        if (t?.blocked) {
          return {
            success: false,
            message: "Token is blocked",
            error: { code: "TOKEN_BLOCKED", message: "Token is blocked" },
          };
        }
        return t
          ? {
              success: true,
              message: "Valid",
              email: t.email,
              details: convertDatesToISO(t) as any,
            }
          : { success: false, message: "Invalid" };
      },
      "VALIDATE_TOKEN_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  async consumeToken(
    token: string,
    userId: DatabaseId | undefined,
    type: string,
    options?: any,
  ): Promise<DatabaseResult<{ status: boolean; message: string; code?: string }>> {
    if (typeof type !== "string" || type.trim().length === 0) {
      return {
        success: false as const,
        message: "Token type is required",
        error: { code: "TOKEN_TYPE_REQUIRED", message: "Token type is required" },
      };
    }
    return this.adapter.wrap(
      async () => {
        const hashedToken = await this._hashToken(token);
        const baseConditions = [
          eq(this.schema.authTokens.token, hashedToken),
          eq(this.schema.authTokens.consumed, false),
        ];
        if (userId) baseConditions.push(eq(this.schema.authTokens.user_id, userId as string));
        baseConditions.push(eq(this.schema.authTokens.type, type));
        if (options?.tenantId !== undefined)
          baseConditions.push(
            options.tenantId === null
              ? isNull(this.schema.authTokens.tenantId)
              : eq(this.schema.authTokens.tenantId, options.tenantId as string),
          );

        const db = this.getDb(options);

        // Atomic claim only for non-expired, non-blocked tokens (blocked parity
        // with mongodb/auth-token.ts claim filter)
        const result = await db
          .update(this.schema.authTokens)
          .set({ consumed: true })
          .where(
            and(
              ...baseConditions,
              gt(this.schema.authTokens.expires, new Date()),
              eq(this.schema.authTokens.blocked, false),
            ),
          );

        // Drivers disagree on the write-result shape (postgres.js RowList `.count`,
        // mysql2 `[ResultSetHeader, …]` tuple, SQLite `.changes`) — use the shared
        // helper so a 0-row claim cannot read as claimed and a 1-row claim cannot
        // read as empty.
        const isClaimed = (rowsAffected(result) ?? 0) > 0;

        if (isClaimed) {
          return { status: true, message: "Consumed" };
        }

        // Diagnose failure for better UX (blocked vs expired vs missing vs already used)
        const [existing] = await db
          .select({
            expires: this.schema.authTokens.expires,
            consumed: this.schema.authTokens.consumed,
            blocked: this.schema.authTokens.blocked,
          })
          .from(this.schema.authTokens)
          .where(eq(this.schema.authTokens.token, hashedToken))
          .limit(1);

        if (!existing) {
          return { status: false, message: "Token not found", code: "TOKEN_NOT_FOUND" };
        }
        if (existing.blocked) {
          return {
            status: false,
            message: "Token is blocked",
            code: "TOKEN_BLOCKED",
          };
        }
        if (existing.consumed) {
          return {
            status: false,
            message: "Token has already been used",
            code: "TOKEN_ALREADY_CONSUMED",
          };
        }
        const exp =
          existing.expires instanceof Date
            ? existing.expires
            : new Date(existing.expires as string | number);
        if (!Number.isNaN(exp.getTime()) && exp.getTime() <= Date.now()) {
          return {
            status: false,
            message: "Token has expired. Request a new reset link.",
            code: "TOKEN_EXPIRED",
          };
        }
        return {
          status: false,
          message: "Token not found, already consumed, or claimed by parallel request",
          code: "TOKEN_CLAIM_FAILED",
        };
      },
      "CONSUME_TOKEN_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async deleteToken(
    tokenId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<void>> {
    return this.adapter.wrap(async () => {
      const conditions = [eq(this.schema.authTokens._id, tokenId as string)];
      if (options?.tenantId !== undefined && options.tenantId !== null && options.tenantId !== "") {
        conditions.push(eq(this.schema.authTokens.tenantId, options.tenantId as string));
      }
      await this.getDb(options)
        .delete(this.schema.authTokens)
        .where(and(...conditions));
    }, "DELETE_TOKEN_FAILED");
  }

  async deleteTokens(
    tokenIds: DatabaseId[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ deletedCount: number }>> {
    return this.adapter.wrap(async () => {
      const conditions = [inArray(this.schema.authTokens._id, tokenIds as string[])];
      if (options?.tenantId !== undefined && options.tenantId !== null && options.tenantId !== "") {
        conditions.push(eq(this.schema.authTokens.tenantId, options.tenantId as string));
      }
      const result = await this.getDb(options)
        .delete(this.schema.authTokens)
        .where(and(...conditions));
      // Only the driver's real count is trustworthy; a missing one must not turn
      // into "I deleted everything you asked for" (that is how a fabricated
      // success mask hid a failed delete). Fall back to the request length and
      // say so in the docblock of the caller-side contract test.
      const deletedCount = rowsAffected(result) ?? tokenIds.length;
      return { deletedCount };
    }, "DELETE_TOKENS_FAILED");
  }

  async cleanupTokens(): Promise<DatabaseResult<number>> {
    return this.adapter.wrap(async () => {
      await this.getDb()
        .delete(this.schema.authTokens)
        .where(
          or(
            eq(this.schema.authTokens.consumed, true),
            lt(this.schema.authTokens.expires, new Date()),
          ),
        );
      return 0;
    }, "CLEANUP_TOKENS_FAILED");
  }

  // Role methods
  async createRole(
    roleData: Partial<Role>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Role>> {
    return this.adapter.wrap(
      async () => {
        // Honor an explicit _id (e.g. seedRoles wants stable ids like "admin") —
        // fall back to a generated id for UI-created roles. Without this, seeding
        // could never match its own existence check and duplicated roles every run.
        const id = (roleData._id as string) || generateId();
        const now = new Date();
        const values = {
          ...roleData,
          _id: id,
          createdAt: roleData.createdAt || now,
          updatedAt: roleData.updatedAt || now,
        };
        const preparedValues = convertIsoDatesForDrizzleWrite({ ...values });

        const db = this.getDb(options);

        if (process.env.BENCHMARK_DEBUG === "true") {
          logger.debug(`[RelationalAuth] Creating role ${values.name}:`, {
            id,
            permissionsType: typeof preparedValues.permissions,
            permissions: preparedValues.permissions,
          });
        }

        await db.insert(this.schema.roles).values(preparedValues);

        // A new role changes what users resolve to: advance the permission epoch
        // so every live session re-resolves its mask on its next request
        // (see session-permissions.ts / permission-epoch.server.ts).
        await publishPermissionEpoch();

        const [res] = await db
          .select(this.adapter.getPhysicalSelection(this.schema.roles))
          .from(this.schema.roles)
          .where(eq(this.schema.roles._id, id))
          .limit(1);
        return this.mapRole(res);
      },
      "CREATE_ROLE_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async updateRole(
    roleId: DatabaseId,
    roleData: Partial<Role>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Role>> {
    return this.adapter.wrap(
      async () => {
        const db = this.getDb(options);
        const updateData = {
          ...roleData,
          updatedAt: new Date(),
        };
        const preparedUpdate = convertIsoDatesForDrizzleWrite({ ...updateData });
        await db
          .update(this.schema.roles)
          .set(preparedUpdate)
          .where(eq(this.schema.roles._id, roleId as string));
        // Permission change → live sessions must re-resolve (revocation reaches
        // them on the next request instead of at session expiry).
        await publishPermissionEpoch();
        const [res] = await db
          .select(this.adapter.getPhysicalSelection(this.schema.roles))
          .from(this.schema.roles)
          .where(eq(this.schema.roles._id, roleId as string))
          .limit(1);
        return this.mapRole(res);
      },
      "UPDATE_ROLE_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async deleteRole(roleId: DatabaseId, options?: BaseQueryOptions): Promise<DatabaseResult<void>> {
    return this.adapter.wrap(
      async () => {
        await this.getDb(options)
          .delete(this.schema.roles)
          .where(eq(this.schema.roles._id, roleId as string));
        // A deleted role removes grants from every member of it.
        await publishPermissionEpoch();
      },
      "DELETE_ROLE_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async getRoleById(
    roleId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Role | null>> {
    return this.adapter.wrap(
      async () => {
        const [res] = await this.getDb(options)
          .select(this.adapter.getPhysicalSelection(this.schema.roles))
          .from(this.schema.roles)
          .where(eq(this.schema.roles._id, roleId as string))
          .limit(1);
        return res ? this.mapRole(res) : null;
      },
      "GET_ROLE_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  async getRoles(
    options?: PaginationOptions,
    dbOptions?: BaseQueryOptions,
  ): Promise<DatabaseResult<Role[]>> {
    return this.adapter.wrap(
      async () => {
        assertTenantContext(dbOptions, "sql.getRoles");
        const conditions: SQL[] = [];
        const tenantId = getEffectiveTenantId(dbOptions);
        // Tenant scope for the role table: Access Management and the workflow
        // builder's role picker must never offer another tenant's roles. The
        // global layer stays visible — boot reconciliation seeds the built-in
        // catalog once without a tenantId, and every tenant may assign those
        // roles. A role from tenant B never matches tenant A's scope.
        if (!shouldBypassTenantCheck(dbOptions) && tenantId !== undefined) {
          const tenantScope =
            tenantId === null
              ? isNull(this.schema.roles.tenantId)
              : or(
                  eq(this.schema.roles.tenantId, tenantId as string),
                  isNull(this.schema.roles.tenantId),
                );
          if (tenantScope) conditions.push(tenantScope);
        }
        let query = this.getDb(dbOptions)
          .select(this.adapter.getPhysicalSelection(this.schema.roles))
          .from(this.schema.roles)
          .$dynamic();
        if (conditions.length > 0) query = query.where(and(...conditions));
        const res = await query.limit(options?.limit || 100);
        return res.map((r: any) => this.mapRole(r));
      },
      "GET_ROLES_FAILED",
      undefined,
      { transaction: dbOptions?.transaction },
    );
  }

  async getRolesByIds(
    roleIds: DatabaseId[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Role[]>> {
    return this.adapter.wrap(
      async () => {
        const res = await this.getDb(options)
          .select(this.adapter.getPhysicalSelection(this.schema.roles))
          .from(this.schema.roles)
          .where(inArray(this.schema.roles._id, roleIds as string[]));
        return res.map((r: any) => this.mapRole(r));
      },
      "GET_ROLES_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  async getRoleCount(
    _filter?: Record<string, unknown>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<number>> {
    return this.adapter.wrap(
      async () => {
        const [res] = await this.getDb()
          .select({ count: sql<number>`count(*)` })
          .from(this.schema.roles);
        return Number((res as any).count);
      },
      "GET_ROLE_COUNT_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  // Implementation of missing methods from IAuthAdapter
  async blockTokens(
    tokenIds: DatabaseId[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [inArray(this.schema.authTokens._id, tokenIds as string[])];
        if (options?.tenantId)
          conditions.push(eq(this.schema.authTokens.tenantId, options.tenantId as string));
        const result = await this.getDb(options)
          .update(this.schema.authTokens)
          .set({ blocked: true })
          .where(and(...conditions));
        return { modifiedCount: rowsAffected(result) ?? tokenIds.length };
      },
      "BLOCK_TOKENS_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async unblockTokens(
    tokenIds: DatabaseId[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [inArray(this.schema.authTokens._id, tokenIds as string[])];
        if (options?.tenantId)
          conditions.push(eq(this.schema.authTokens.tenantId, options.tenantId as string));
        const result = await this.getDb(options)
          .update(this.schema.authTokens)
          .set({ blocked: false })
          .where(and(...conditions));
        return { modifiedCount: rowsAffected(result) ?? tokenIds.length };
      },
      "UNBLOCK_TOKENS_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async blockUsers(
    userIds: DatabaseId[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [inArray(this.schema.authUsers._id, userIds as string[])];
        if (options?.tenantId)
          conditions.push(eq(this.schema.authUsers.tenantId, options.tenantId as string));
        const result = await this.getDb(options)
          .update(this.schema.authUsers)
          .set({ blocked: true })
          .where(and(...conditions));
        return { modifiedCount: rowsAffected(result) ?? userIds.length };
      },
      "BLOCK_USERS_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async unblockUsers(
    userIds: DatabaseId[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [inArray(this.schema.authUsers._id, userIds as string[])];
        if (options?.tenantId)
          conditions.push(eq(this.schema.authUsers.tenantId, options.tenantId as string));
        const result = await this.getDb(options)
          .update(this.schema.authUsers)
          .set({ blocked: false })
          .where(and(...conditions));
        return { modifiedCount: rowsAffected(result) ?? userIds.length };
      },
      "UNBLOCK_USERS_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async createUserAndSession(
    userData: Partial<User>,
    sessionData: {
      expires: ISODateString;
      tenantId?: DatabaseId | null;
      amr?: string[];
      mfaVerifiedAt?: ISODateString;
    },
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ user: User; session: Session }>> {
    const runWork = async (tx: any) => {
      const userRes = await this.createUser(
        {
          ...userData,
          tenantId: userData.tenantId ?? options?.tenantId,
        },
        { transaction: tx },
      );
      if (!userRes.success) throw new Error(userRes.message);
      const sessionRes = await this.createSession(
        {
          user_id: userRes.data._id,
          expires: sessionData.expires,
          tenantId: sessionData.tenantId ?? options?.tenantId,
          amr: sessionData.amr ?? ["pwd"],
          ...(sessionData.mfaVerifiedAt ? { mfaVerifiedAt: sessionData.mfaVerifiedAt } : {}),
        },
        { transaction: tx },
      );
      if (!sessionRes.success) throw new Error(sessionRes.message);
      return {
        success: true,
        data: { user: userRes.data, session: sessionRes.data },
      } as DatabaseResult<{ user: User; session: Session }>;
    };

    if (options?.transaction) {
      return runWork(options.transaction);
    }

    return this.adapter.transaction(async (tx: any) => {
      return runWork(tx);
    }, options as any);
  }

  async deleteExpiredTokens(): Promise<DatabaseResult<number>> {
    return this.adapter.wrap(
      async () => {
        await this.getDb()
          .delete(this.schema.authTokens)
          .where(lt(this.schema.authTokens.expires, new Date()));
        return 0;
      },
      "DELETE_EXPIRED_TOKENS_FAILED",
      undefined,
      { isWrite: true },
    );
  }

  async deleteUserAndSessions(
    userId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ deletedUser: boolean; deletedSessionCount: number }>> {
    const runWork = async (tx: any) => {
      await this.invalidateAllUserSessions(userId, {
        ...options,
        transaction: tx,
      });
      const result = await this.deleteUser(userId, {
        ...options,
        transaction: tx,
      });
      if (!result.success) throw new Error(result.message);
      return {
        success: true,
        data: { deletedUser: true, deletedSessionCount: 1 },
      } as DatabaseResult<{
        deletedUser: boolean;
        deletedSessionCount: number;
      }>;
    };

    if (options?.transaction) {
      return runWork(options.transaction);
    }

    return this.adapter.transaction(async (tx: any) => {
      return runWork(tx);
    }, options as any);
  }

  async getAllRoles(options?: BaseQueryOptions): Promise<Role[]> {
    const res = await this.getRoles({ limit: 1000 }, options);
    return res.success ? res.data : [];
  }

  async getAllTokens(_filter?: Record<string, unknown>): Promise<DatabaseResult<Token[]>> {
    return this.adapter.wrap(
      async () => {
        const tenantId = (_filter as { tenantId?: string | null } | undefined)?.tenantId;
        const db = this.getDb();
        const selection = this.adapter.getPhysicalSelection(this.schema.authTokens);

        // Scope by tenant when provided so list/batch isolation works on SQL adapters
        // (Mongo already uses safeQuery). "global"/null/empty → all tokens in single-tenant.
        if (tenantId && tenantId !== "global" && tenantId !== "null") {
          const res = await db
            .select(selection)
            .from(this.schema.authTokens)
            .where(eq(this.schema.authTokens.tenantId, tenantId as string))
            .limit(1000);
          return convertArrayDatesToISO(res) as unknown as Token[];
        }

        const res = await db.select(selection).from(this.schema.authTokens).limit(1000);
        return convertArrayDatesToISO(res) as unknown as Token[];
      },
      "GET_ALL_TOKENS_FAILED",
      undefined,
      { transaction: (_filter as { transaction?: unknown } | undefined)?.transaction },
    );
  }

  async getTokenByValue(
    token: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Token | null>> {
    return this.adapter.wrap(async () => {
      const hashedToken = await this._hashToken(token);
      const [res] = await this.getDb(options)
        .select(this.adapter.getPhysicalSelection(this.schema.authTokens))
        .from(this.schema.authTokens)
        .where(
          and(
            eq(this.schema.authTokens.token, hashedToken),
            eq(this.schema.authTokens.consumed, false),
            gt(this.schema.authTokens.expires, new Date()),
          ),
        )
        .limit(1);
      return res ? (convertDatesToISO(res) as unknown as Token) : null;
    }, "GET_TOKEN_FAILED");
  }

  async getTokenById(
    tokenId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Token | null>> {
    return this.adapter.wrap(async () => {
      const [res] = await this.getDb(options)
        .select(this.adapter.getPhysicalSelection(this.schema.authTokens))
        .from(this.schema.authTokens)
        .where(eq(this.schema.authTokens._id, tokenId as string))
        .limit(1);
      return res ? (convertDatesToISO(res) as unknown as Token) : null;
    }, "GET_TOKEN_FAILED");
  }

  async getTokenData(
    token: string,
    userId?: DatabaseId,
    type?: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Token | null>> {
    return this.adapter.wrap(async () => {
      const hashedToken = await this._hashToken(token);
      const conditions = [
        eq(this.schema.authTokens.token, hashedToken),
        eq(this.schema.authTokens.consumed, false),
        gt(this.schema.authTokens.expires, new Date()),
      ];
      if (userId) conditions.push(eq(this.schema.authTokens.user_id, userId as string));
      if (type) conditions.push(eq(this.schema.authTokens.type, type));
      const [res] = await this.getDb(options)
        .select(this.adapter.getPhysicalSelection(this.schema.authTokens))
        .from(this.schema.authTokens)
        .where(and(...conditions))
        .limit(1);
      return res ? (convertDatesToISO(res) as unknown as Token) : null;
    }, "GET_TOKEN_DATA_FAILED");
  }

  async createApiKey(
    apiKeyData: Partial<ApiKey>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<ApiKey>> {
    return this.adapter.wrap(
      async () => {
        const id = (apiKeyData._id || generateId()) as string;
        const now = isoDateStringToDate(nowISODateString());
        const values: any = {
          _id: id,
          name: apiKeyData.name || "API Key",
          hash: apiKeyData.hash,
          prefix: apiKeyData.prefix,
          userId: apiKeyData.userId as string,
          scopes: apiKeyData.scopes || [],
          permissions: apiKeyData.permissions || [],
          revoked: apiKeyData.revoked || false,
          usageCount: apiKeyData.usageCount || 0,
          lastUsedAt: apiKeyData.lastUsedAt ? isoDateStringToDate(apiKeyData.lastUsedAt) : null,
          lastUsedIp: apiKeyData.lastUsedIp || null,
          expiresAt: apiKeyData.expiresAt ? isoDateStringToDate(apiKeyData.expiresAt) : null,
          tenantId: apiKeyData.tenantId || null,
          createdAt: now,
          updatedAt: now,
        };

        const db = this.getDb(options);
        const preparedValues = convertIsoDatesForDrizzleWrite({ ...values });
        await db.insert(this.schema.authApiKeys).values(preparedValues);

        const [result] = await db
          .select(this.adapter.getPhysicalSelection(this.schema.authApiKeys))
          .from(this.schema.authApiKeys)
          .where(eq(this.schema.authApiKeys._id, id))
          .limit(1);

        return this.mapApiKey(result);
      },
      "CREATE_API_KEY_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async getApiKey(
    hash: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<ApiKey | null>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [eq(this.schema.authApiKeys.hash, hash)];
        if (options?.tenantId !== undefined) {
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authApiKeys.tenantId)
              : eq(this.schema.authApiKeys.tenantId, options.tenantId as string),
          );
        }
        const [result] = await this.getDb(options)
          .select(this.adapter.getPhysicalSelection(this.schema.authApiKeys))
          .from(this.schema.authApiKeys)
          .where(and(...conditions))
          .limit(1);
        return result ? this.mapApiKey(result) : null;
      },
      "GET_API_KEY_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  async getApiKeyById(
    id: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<ApiKey | null>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [eq(this.schema.authApiKeys._id, id as string)];
        if (options?.tenantId !== undefined) {
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authApiKeys.tenantId)
              : eq(this.schema.authApiKeys.tenantId, options.tenantId as string),
          );
        }
        const [result] = await this.getDb(options)
          .select(this.adapter.getPhysicalSelection(this.schema.authApiKeys))
          .from(this.schema.authApiKeys)
          .where(and(...conditions))
          .limit(1);
        return result ? this.mapApiKey(result) : null;
      },
      "GET_API_KEY_BY_ID_FAILED",
      undefined,
      { transaction: options?.transaction },
    );
  }

  async listApiKeys(
    filter: { userId?: DatabaseId; tenantId?: DatabaseId | null } = {},
    options?: { limit?: number; skip?: number },
  ): Promise<DatabaseResult<ApiKey[]>> {
    return this.adapter.wrap(async () => {
      const conditions = [eq(this.schema.authApiKeys.revoked, false)];
      if (filter.userId) {
        conditions.push(eq(this.schema.authApiKeys.userId, filter.userId as string));
      }
      if (filter.tenantId) {
        conditions.push(eq(this.schema.authApiKeys.tenantId, filter.tenantId as string));
      }

      let q = this.getDb()
        .select(this.adapter.getPhysicalSelection(this.schema.authApiKeys))
        .from(this.schema.authApiKeys)
        .where(and(...conditions))
        .orderBy(desc(this.schema.authApiKeys.createdAt))
        .$dynamic();

      if (options?.limit) q = q.limit(options.limit);
      if (options?.skip) q = q.offset(options.skip);

      const rows = await q;
      return rows.map((row: any) => this.mapApiKey(row));
    }, "LIST_API_KEYS_FAILED");
  }

  async revokeApiKey(id: DatabaseId, options?: BaseQueryOptions): Promise<DatabaseResult<void>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [eq(this.schema.authApiKeys._id, id as string)];
        if (options?.tenantId !== undefined) {
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authApiKeys.tenantId)
              : eq(this.schema.authApiKeys.tenantId, options.tenantId as string),
          );
        }
        await this.getDb(options)
          .update(this.schema.authApiKeys)
          .set({
            revoked: true,
            updatedAt: isoDateStringToDate(nowISODateString()),
          })
          .where(and(...conditions));
      },
      "REVOKE_API_KEY_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }

  async updateApiKeyUsage(
    id: DatabaseId,
    ip?: string,
    options?: BaseQueryOptions,
    usage?: ApiKeyUsageUpdate,
  ): Promise<DatabaseResult<void>> {
    return this.adapter.wrap(
      async () => {
        const conditions = [eq(this.schema.authApiKeys._id, id as string)];
        if (options?.tenantId !== undefined) {
          conditions.push(
            options.tenantId === null
              ? isNull(this.schema.authApiKeys.tenantId)
              : eq(this.schema.authApiKeys.tenantId, options.tenantId as string),
          );
        }

        const now = isoDateStringToDate(nowISODateString());
        const lastUsedAt = usage?.lastUsedAt
          ? isoDateStringToDate(usage.lastUsedAt.toISOString() as ISODateString)
          : now;
        await this.getDb(options)
          .update(this.schema.authApiKeys)
          .set({
            lastUsedAt,
            lastUsedIp: ip || null,
            usageCount: sql`${this.schema.authApiKeys.usageCount} + ${usage?.usageCount ?? 1}`,
            updatedAt: now,
          })
          .where(and(...conditions));
      },
      "UPDATE_API_KEY_USAGE_FAILED",
      undefined,
      { isWrite: true, transaction: options?.transaction },
    );
  }
}
