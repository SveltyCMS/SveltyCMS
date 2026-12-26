/**
 * @file src/databases/mongodb/auth-module.ts
 * @description Consolidated Authentication module for the MongoDB adapter.
 * Handles users, sessions, tokens, API keys, and roles with full tenant isolation.
 *
 * Features:
 * - UserSchema & UserAdapter (CRUD, locking, password hashing, session validation)
 * - SessionSchema & SessionAdapter (TTL, rotation, transactions on replica sets)
 * - TokenSchema & TokenAdapter (SHA-256 hashing, atomic consume, legacy migration)
 * - ApiKeySchema & ApiKeyAdapter (creation, lookup, revocation, usage tracking)
 * - MongoAuthModule orchestrating all auth entities and roles
 */

import { DatabaseModule } from "../core/base-adapter";
import type {
  IAuthAdapter,
  DatabaseResult,
  DatabaseId,
  BaseQueryOptions,
  PaginationOptions,
  Role,
  Token,
  User,
  ISODateString,
  ApiKey,
  ApiKeyUsageUpdate,
} from "../db-interface";
import type { MongoAdapterCore } from "./adapter-core";
import type { Session } from "@src/databases/auth/types";
import { generateRandomToken } from "@src/databases/auth/constants";
import { publishPermissionEpoch } from "@src/databases/auth/revocation-publish.server";
import { normalizeEmail } from "@src/utils/normalize-email";
import { hashPassword } from "@src/utils/security/crypto";
import { safeQuery } from "@src/utils/security/safe-query";
import { logger } from "@src/utils/logger";
import { stripPrivilegeEscalationFields } from "@utils/security/user-attribute-policy";
import mongoose, { Schema, type Connection, type Model } from "mongoose";
import {
  convertMongoSessionToISO,
  convertMongoUserToISO,
  createDatabaseError,
  generateId,
  getOrCreateModel,
} from "./mongodb-utils";
import { roleSchema } from "./schema";

// ─── Sessions ─────────────────────────────────────────────────────────────────
export const SessionSchema = new Schema(
  {
    _id: { type: String, required: true },
    expires: { type: Date, required: true },
    user_id: { type: String, required: true, ref: "auth_users" },
    tenantId: { type: String },
    rotated: { type: Boolean, default: false },
    rotatedTo: { type: String },
    lastActiveAt: { type: Date, default: Date.now },
    userAgent: { type: String }, // Device tracking (browser/OS info)
    deviceId: { type: String }, // Stable per-device id (client-generated, localStorage)
    ipAddress: { type: String }, // Security auditing (client IP)
    amr: { type: [String], default: undefined }, // Authentication Method References (["pwd", "mfa"])
    mfaVerifiedAt: { type: Date }, // When MFA was proven for this session
  },
  {
    timestamps: true,
    collection: "auth_sessions",
    _id: false,
  },
);

SessionSchema.index({ expires: 1 }, { expireAfterSeconds: 0 });
SessionSchema.index({ user_id: 1, tenantId: 1 });
SessionSchema.index({ tenantId: 1 });
SessionSchema.index({ rotated: 1 });

export class SessionAdapter {
  private _SessionModel: Model<Session> | null = null;
  /**
   * Wired by AuthModule from the adapter capabilities (detected at connect via
   * `hello`). Standalone MongoDB has no transactions, so rotation degrades to
   * sequential writes instead of throwing from `startSession()`.
   */
  private useTransactions = false;
  private warnedNoTransaction = false;

  public setTransactionSupport(enabled: boolean): void {
    this.useTransactions = enabled;
  }

  private get SessionModel(): Model<Session> {
    if (!this._SessionModel) {
      this._SessionModel = getOrCreateModel(mongoose, "auth_sessions", SessionSchema);
    }
    return this._SessionModel;
  }

  /**
   * Explicitly set the model using a specific connection to support isolated adapters.
   */
  public setModel(conn: any) {
    this._SessionModel = getOrCreateModel(conn, "auth_sessions", SessionSchema);
  }

  constructor() {}

  async createSession(data: {
    user_id: DatabaseId;
    expires: ISODateString;
    tenantId?: DatabaseId | null;
    userAgent?: string;
    deviceId?: string;
    ipAddress?: string;
    amr?: string[];
    mfaVerifiedAt?: ISODateString;
  }): Promise<DatabaseResult<Session>> {
    try {
      const session = new this.SessionModel({
        ...data,
        _id: generateId(),
      });
      await session.save();

      const sessionObj = session.toObject();
      return { success: true, data: this.mapSession(sessionObj) };
    } catch (err) {
      const message = "Session creation failed";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "SESSION_CREATE_ERROR", message },
      };
    }
  }

  private mapSession(session: any): Session {
    return convertMongoSessionToISO(session) as Session;
  }

  async validateSession(sessionId: DatabaseId): Promise<DatabaseResult<Session | null>> {
    try {
      // Atomic findOneAndUpdate to refresh lastActiveAt and fix TOCTOU race condition
      const filter: any = {
        _id: sessionId,
        expires: { $gt: new Date() },
        rotated: { $ne: true }, // Ensure session hasn't been rotated away
      };

      const sessionData = await this.SessionModel.findOneAndUpdate(
        filter,
        { $set: { lastActiveAt: new Date() } },
        { returnDocument: "after", lean: true },
      );

      if (!sessionData) {
        return { success: true, data: null };
      }
      return { success: true, data: this.mapSession(sessionData) };
    } catch (err) {
      const message = "Session validation failed";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "SESSION_VALIDATE_ERROR", message },
      };
    }
  }

  async deleteSession(
    sessionId: DatabaseId,
    optionsOrTenant?: BaseQueryOptions | DatabaseId | string | null,
  ): Promise<DatabaseResult<void>> {
    try {
      const tenantId = this.resolveTenantId(
        optionsOrTenant as BaseQueryOptions | DatabaseId | null,
      );
      const opts =
        optionsOrTenant && typeof optionsOrTenant === "object" ? optionsOrTenant : undefined;
      const filter = safeQuery({ _id: sessionId } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: opts?.systemScope,
        bypassSafeQuery: opts?.bypassSafeQuery,
      });
      const result = await this.SessionModel.findOneAndDelete(filter);
      if (!result) {
        return {
          success: false,
          message: "Session not found",
          error: { code: "SESSION_NOT_FOUND", message: "Session not found" },
        };
      }
      return { success: true, data: undefined };
    } catch (err) {
      const message = "Session deletion failed";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "SESSION_DELETE_ERROR", message },
      };
    }
  }

  async updateSessionExpiry(
    sessionId: DatabaseId,
    newExpiry: ISODateString,
    optionsOrTenant?: BaseQueryOptions | DatabaseId | string | null,
  ): Promise<DatabaseResult<Session>> {
    try {
      const tenantId = this.resolveTenantId(
        optionsOrTenant as BaseQueryOptions | DatabaseId | null,
      );
      const opts =
        optionsOrTenant && typeof optionsOrTenant === "object" ? optionsOrTenant : undefined;
      const filter = safeQuery({ _id: sessionId } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: opts?.systemScope,
        bypassSafeQuery: opts?.bypassSafeQuery,
      });
      const session = await this.SessionModel.findOneAndUpdate(
        filter,
        { expires: new Date(newExpiry) },
        { returnDocument: "after", lean: true },
      ).lean();
      if (!session) {
        throw new Error("Session not found");
      }
      return { success: true, data: session as Session };
    } catch (err) {
      return {
        success: false,
        message: "Session update failed",
        error: { code: "SESSION_UPDATE_ERROR", message: String(err) },
      };
    }
  }

  /** Extract tenantId whether callers pass a raw id or BaseQueryOptions. */
  private resolveTenantId(
    optionsOrTenant?: BaseQueryOptions | DatabaseId | null,
  ): DatabaseId | null | undefined {
    if (optionsOrTenant == null) return optionsOrTenant as null | undefined;
    if (typeof optionsOrTenant === "string") return optionsOrTenant as DatabaseId;
    if (typeof optionsOrTenant === "object" && "tenantId" in (optionsOrTenant as object)) {
      return (optionsOrTenant as BaseQueryOptions).tenantId as DatabaseId | null | undefined;
    }
    return undefined;
  }

  async invalidateAllUserSessions(
    userId: DatabaseId,
    optionsOrTenant?: BaseQueryOptions | DatabaseId | null,
  ): Promise<DatabaseResult<void>> {
    try {
      const tenantId = this.resolveTenantId(optionsOrTenant);
      const opts =
        optionsOrTenant && typeof optionsOrTenant === "object" ? optionsOrTenant : undefined;
      const filter = safeQuery({ user_id: userId } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: opts?.systemScope,
        bypassSafeQuery: opts?.bypassSafeQuery,
      });
      await this.SessionModel.deleteMany(filter);
      return { success: true, data: undefined };
    } catch (err) {
      return {
        success: false,
        message: "Session invalidation failed",
        error: { code: "SESSION_INVALIDATE_ERROR", message: String(err) },
      };
    }
  }

  async getActiveSessions(
    userId: DatabaseId,
    optionsOrTenant?: BaseQueryOptions | DatabaseId | null,
  ): Promise<DatabaseResult<Session[]>> {
    try {
      const tenantId = this.resolveTenantId(optionsOrTenant);
      const opts =
        optionsOrTenant && typeof optionsOrTenant === "object" ? optionsOrTenant : undefined;
      if (!userId) {
        return { success: true, data: [] };
      }
      // Retired (rotated) ids are not usable sessions — parity with SQL, which deletes
      // the old row on rotation, and with this adapter's own validateSession filter.
      const filter = safeQuery(
        {
          user_id: userId,
          expires: { $gt: new Date() },
          rotated: { $ne: true },
        },
        tenantId as string,
        {
          includeDeleted: true,
          systemScope: opts?.systemScope,
          bypassSafeQuery: opts?.bypassSafeQuery,
        },
      );
      const sessions = await this.SessionModel.find(
        filter as unknown as Parameters<typeof this.SessionModel.find>[0],
      ).lean();
      // Normalize lean docs so callers always get ISO-friendly session shapes
      return {
        success: true,
        data: (sessions || []).map((s) => this.mapSession(s)) as Session[],
      };
    } catch (err) {
      logger.error("Failed to get active sessions", err);
      return {
        success: false,
        message: "Failed to get active sessions",
        error: { code: "SESSION_GET_ERROR", message: String(err) },
      };
    }
  }

  async getAllActiveSessions(options?: BaseQueryOptions): Promise<DatabaseResult<Session[]>> {
    try {
      const filter = safeQuery({ expires: { $gt: new Date() } } as any, options?.tenantId, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const sessions = await this.SessionModel.find(
        filter as unknown as Parameters<typeof this.SessionModel.find>[0],
      ).lean();
      return { success: true, data: sessions.map((s) => this.mapSession(s)) };
    } catch (err) {
      const message = "Failed to get all active sessions";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "SESSION_GET_ERROR", message },
      };
    }
  }

  async getSessionTokenData(
    sessionId: DatabaseId,
    optionsOrTenant?: BaseQueryOptions | DatabaseId | null,
  ): Promise<
    DatabaseResult<{
      expiresAt: ISODateString;
      user_id: DatabaseId;
      amr?: string[];
      mfaVerifiedAt?: ISODateString;
    } | null>
  > {
    try {
      const tenantId = this.resolveTenantId(optionsOrTenant);
      const opts =
        optionsOrTenant && typeof optionsOrTenant === "object" ? optionsOrTenant : undefined;
      const filter = safeQuery({ _id: sessionId } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: opts?.systemScope,
        bypassSafeQuery: opts?.bypassSafeQuery,
      });
      const session = await this.SessionModel.findOne(filter).lean();
      if (!session) return { success: true, data: null };
      const rawAmr = (session as { amr?: unknown }).amr;
      const amr = Array.isArray(rawAmr)
        ? rawAmr.filter((value): value is string => typeof value === "string" && value.length > 0)
        : undefined;
      const rawMfaVerifiedAt = (session as { mfaVerifiedAt?: unknown }).mfaVerifiedAt;
      const mfaVerifiedAt =
        rawMfaVerifiedAt instanceof Date
          ? (rawMfaVerifiedAt.toISOString() as ISODateString)
          : typeof rawMfaVerifiedAt === "string" && rawMfaVerifiedAt.length > 0
            ? (rawMfaVerifiedAt as ISODateString)
            : undefined;
      return {
        success: true,
        data: {
          expiresAt: new Date(session.expires).toISOString() as ISODateString,
          user_id: session.user_id as DatabaseId,
          ...(amr && amr.length > 0 ? { amr } : {}),
          ...(mfaVerifiedAt ? { mfaVerifiedAt } : {}),
        },
      };
    } catch (err) {
      return {
        success: false,
        message: "Failed to get session data",
        error: { code: "SESSION_GET_ERROR", message: String(err) },
      };
    }
  }

  async rotateToken(
    oldSessionId: DatabaseId,
    expiresAt: ISODateString,
    optionsOrTenant?: BaseQueryOptions | DatabaseId | string | null,
  ): Promise<DatabaseResult<string>> {
    const sessionHost = this.SessionModel.db;
    const session = this.useTransactions ? await sessionHost.startSession() : null;
    if (session) {
      session.startTransaction();
    } else if (!this.warnedNoTransaction) {
      this.warnedNoTransaction = true;
      logger.debug(
        "[Sessions] Rotation runs without a transaction — MongoDB standalone has no transaction support",
      );
    }
    const txOpts = session ? { session } : {};

    try {
      const tenantId = this.resolveTenantId(
        optionsOrTenant as BaseQueryOptions | DatabaseId | null,
      );
      const opts =
        optionsOrTenant && typeof optionsOrTenant === "object" ? optionsOrTenant : undefined;
      const filter = safeQuery(
        { _id: oldSessionId, rotated: { $ne: true } } as any,
        tenantId as string,
        {
          includeDeleted: true,
          systemScope: opts?.systemScope,
          bypassSafeQuery: opts?.bypassSafeQuery,
        },
      );
      const oldSession = await this.SessionModel.findOne(filter, null, txOpts).lean();

      if (!oldSession) {
        throw new Error("Original session not found or already rotated");
      }

      const newId = generateId();

      // Mark old as rotated (keep tenant predicate from `filter`)
      await this.SessionModel.updateOne(
        filter,
        { $set: { rotated: true, rotatedTo: newId } },
        txOpts,
      );

      // Create new session
      const Model = this.SessionModel;
      const newSession = new Model({
        _id: newId,
        user_id: oldSession.user_id,
        tenantId: oldSession.tenantId,
        expires: new Date(expiresAt),
        // Rotation swaps the session id only — MFA proof and device metadata must survive it.
        userAgent: oldSession.userAgent,
        deviceId: oldSession.deviceId,
        ipAddress: oldSession.ipAddress,
        amr: oldSession.amr,
        mfaVerifiedAt: oldSession.mfaVerifiedAt,
      });
      await newSession.save(txOpts);

      if (session) {
        await session.commitTransaction();
      }
      return { success: true, data: newId };
    } catch (err: any) {
      if (session) {
        await session.abortTransaction().catch(() => {});
      }
      const message = `Token rotation failed: ${err.message}`;
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "SESSION_ROTATE_ERROR", message },
      };
    } finally {
      session?.endSession();
    }
  }

  async deleteExpiredSessions(): Promise<DatabaseResult<number>> {
    try {
      const res = await this.SessionModel.deleteMany({
        expires: { $lt: new Date() },
      } as any);
      return { success: true, data: res.deletedCount };
    } catch (err) {
      return {
        success: false,
        message: "Failed to delete expired sessions",
        error: { code: "SESSION_CLEANUP_ERROR", message: String(err) },
      };
    }
  }
}

// ─── Users ────────────────────────────────────────────────────────────────────
// Types
// Adapter

// Define the User schema
export const UserSchema = new Schema(
  {
    _id: { type: String, required: true }, // UUID as primary key
    email: { type: String, required: true, unique: true }, // User's email, required field
    tenantId: { type: String }, // Tenant identifier for multi-tenancy
    password: { type: String }, // User's password
    // Default "user" mirrors Auth.createUser's `role || "user"` and the relational
    // schema — callers (SCIM, oauth) that bypass the Auth class must not hard-fail.
    role: { type: String, default: "user" }, // User's role
    permissions: [{ type: String }], // User-specific permissions
    username: String,
    firstName: String,
    lastName: String,
    locale: String,
    avatar: String,
    lastAuthMethod: String,
    lastActiveAt: { type: Date, default: Date.now },
    expiresAt: { type: Date },
    isRegistered: Boolean,
    failedAttempts: { type: Number, default: 0 },
    blocked: Boolean,
    isAdmin: Boolean,
    emailVerified: Boolean,
    resetRequestedAt: { type: Date },
    resetToken: String,
    lockoutUntil: { type: Date },
    is2FAEnabled: Boolean,
    twoFactorPending: Boolean,
    totpSecret: String,
    backupCodes: [String],
    last2FAVerification: { type: Date },
    authenticators: [{ type: Schema.Types.Mixed }],
  },
  {
    timestamps: true,
    collection: "auth_users",
    _id: false,
  },
);

// --- Indexes ---
UserSchema.index({ tenantId: 1, email: 1 });
UserSchema.index({ tenantId: 1, role: 1, blocked: 1 });
UserSchema.index({ tenantId: 1, username: 1 }, { sparse: true });

/**
 * UserAdapter class handles all user-related database operations.
 */
export class UserAdapter {
  private _UserModel: Model<User> | null = null;
  private _sessionAdapter: any | null = null;
  private _activeConnection: any = mongoose;

  private get UserModel(): Model<User> {
    if (!this._UserModel) {
      this._UserModel = getOrCreateModel(this._activeConnection, "auth_users", UserSchema);
    }
    return this._UserModel;
  }

  /**
   * Explicitly set the model using a specific connection to support isolated adapters.
   */
  public setModel(conn: any) {
    this._activeConnection = conn || mongoose;
    this._UserModel = getOrCreateModel(this._activeConnection, "auth_users", UserSchema);
  }

  /**
   * Set the session adapter for session validation.
   */
  public setSessionAdapter(adapter: any) {
    this._sessionAdapter = adapter;
  }

  private mapUser(user: any): User {
    return convertMongoUserToISO(user) as User;
  }

  constructor() {}

  async createUser(
    userData: Partial<User>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<User>> {
    try {
      const normalizedData = {
        ...userData,
        email: userData.email ? normalizeEmail(userData.email) : userData.email,
      };

      // Ensure password is hashed if provided and not already hashed
      if (normalizedData.password && !normalizedData.password.startsWith("$argon2")) {
        normalizedData.password = await hashPassword(normalizedData.password);
      }

      // safeQuery used for validation side-effects as per documentation requirement
      safeQuery({}, userData.tenantId as string, {
        systemScope: options.systemScope,
        includeDeleted: true,
      });

      const userId = generateId();
      const Model = this.UserModel;

      // Fail closed on duplicate email (parity with relational createUser). Email is
      // the primary login identifier; the unique index is the backstop, this check
      // keeps the error deterministic for callers (e.g. test seeding).
      if (normalizedData.email) {
        const dup = await Model.findOne({
          email: normalizedData.email,
          ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        })
          .select("_id")
          .lean();
        if (dup) {
          return {
            success: false,
            message: `User with email ${normalizedData.email} already exists`,
            error: {
              code: "USER_ALREADY_EXISTS",
              message: "User already exists",
            },
          };
        }
      }

      const user = new Model({ ...normalizedData, _id: userId });
      await user.save();

      return { success: true, data: this.mapUser(user.toObject()) };
    } catch (err) {
      const message = "Error creating user";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "CREATE_USER_ERROR", message),
      };
    }
  }

  async updateUserAttributes(
    userId: DatabaseId,
    userData: Partial<User>,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<User>> {
    try {
      const normalizedData = { ...userData } as Record<string, unknown>;
      // 🛡️ Fail-closed: never persist role/isAdmin unless explicitly allowed
      if (!options.allowPrivilegeEscalation) {
        stripPrivilegeEscalationFields(normalizedData);
      }
      if (normalizedData.email) {
        normalizedData.email = normalizeEmail(normalizedData.email as string);
      }

      // Ensure password is hashed if provided and not already hashed
      if (
        normalizedData.password &&
        typeof normalizedData.password === "string" &&
        !normalizedData.password.startsWith("$argon2")
      ) {
        normalizedData.password = await hashPassword(normalizedData.password);
      }

      const filter = safeQuery({ _id: userId } as any, options.tenantId as string, {
        systemScope: options.systemScope,
        bypassSafeQuery: options.bypassSafeQuery,
        includeDeleted: true,
      });

      const user = await this.UserModel.findOneAndUpdate(filter, normalizedData, {
        returnDocument: "after",
      }).lean();

      if (!user) {
        return {
          success: false,
          message: "User not found",
          error: { code: "USER_NOT_FOUND", message: "User not found" },
        };
      }

      return { success: true, data: this.mapUser(user) };
    } catch (err) {
      const message = "Error updating user";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "UPDATE_USER_ERROR", message),
      };
    }
  }

  async getAllUsers(
    options: PaginationOptions = {},
    dbOptions: BaseQueryOptions = {},
  ): Promise<DatabaseResult<User[]>> {
    try {
      const filter = safeQuery(options.filter ?? {}, dbOptions.tenantId as string, {
        systemScope: dbOptions.systemScope,
        bypassSafeQuery: dbOptions.bypassSafeQuery,
        includeDeleted: true,
      });

      let query = this.UserModel.find(filter).lean();

      if (options.sortField) {
        query = query.sort({
          [options.sortField]: options.sortDirection === "desc" ? -1 : 1,
        });
      }

      if (options.pageSize) {
        query = query.limit(options.pageSize);
        if (options.page) query = query.skip((options.page - 1) * options.pageSize);
      }

      const [users, total] = await Promise.all([
        query.exec(),
        this.UserModel.countDocuments(filter),
      ]);

      return {
        success: true,
        data: users.map((u) => this.mapUser(u)),
        meta: { total },
      } as any;
    } catch (err) {
      const message = "Error fetching users";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "GET_ALL_USERS_ERROR", message),
      };
    }
  }

  async getUserCount(
    filter: any = {},
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<number>> {
    try {
      const safeFilter = safeQuery(filter, options.tenantId as string, {
        systemScope: options.systemScope,
        bypassSafeQuery: options.bypassSafeQuery,
        includeDeleted: true,
      });

      const count = await this.UserModel.countDocuments(safeFilter);
      return { success: true, data: count };
    } catch (err) {
      const message = "Error counting users";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "GET_USER_COUNT_ERROR", message),
      };
    }
  }

  /** Accept raw tenantId or BaseQueryOptions (SDK passes the latter). */
  private resolveTenantId(
    optionsOrTenant?: BaseQueryOptions | DatabaseId | null,
  ): string | null | undefined {
    if (optionsOrTenant == null) return optionsOrTenant as null | undefined;
    if (typeof optionsOrTenant === "string") return optionsOrTenant;
    if (typeof optionsOrTenant === "object" && "tenantId" in (optionsOrTenant as object)) {
      const t = (optionsOrTenant as BaseQueryOptions).tenantId;
      return t == null ? (t as null | undefined) : String(t);
    }
    return undefined;
  }

  async blockUsers(
    userIds: DatabaseId[],
    optionsOrTenant?: BaseQueryOptions | DatabaseId | null,
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    try {
      const ids = (userIds || []).filter(Boolean);
      if (ids.length === 0) {
        return { success: true, data: { modifiedCount: 0 } };
      }
      const tenantId = this.resolveTenantId(optionsOrTenant);
      const filter = safeQuery({ _id: { $in: ids } } as any, tenantId as string, {
        includeDeleted: true,
      });

      const result = await this.UserModel.updateMany(filter, {
        blocked: true,
        lockoutUntil: new Date(),
      });
      return { success: true, data: { modifiedCount: result.modifiedCount } };
    } catch (err) {
      const message = "Error blocking users";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "BLOCK_USERS_ERROR", message),
      };
    }
  }

  async unblockUsers(
    userIds: DatabaseId[],
    optionsOrTenant?: BaseQueryOptions | DatabaseId | null,
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    try {
      const ids = (userIds || []).filter(Boolean);
      if (ids.length === 0) {
        return { success: true, data: { modifiedCount: 0 } };
      }
      const tenantId = this.resolveTenantId(optionsOrTenant);
      const filter = safeQuery({ _id: { $in: ids } } as any, tenantId as string, {
        includeDeleted: true,
      });

      const result = await this.UserModel.updateMany(filter, {
        blocked: false,
        lockoutUntil: null,
      });
      return { success: true, data: { modifiedCount: result.modifiedCount } };
    } catch (err) {
      const message = "Error unblocking users";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "UNBLOCK_USERS_ERROR", message),
      };
    }
  }

  async deleteUser(
    userId: DatabaseId,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<void>> {
    try {
      const filter = safeQuery({ _id: userId } as any, options.tenantId as string, {
        systemScope: options.systemScope,
        bypassSafeQuery: options.bypassSafeQuery,
        includeDeleted: true,
      });

      const result = await this.UserModel.findOneAndDelete(filter);
      if (!result) {
        return {
          success: false,
          message: "User not found or access denied",
          error: { code: "USER_NOT_FOUND", message: "User not found" },
        };
      }
      return { success: true, data: undefined };
    } catch (err) {
      const message = "Error deleting user";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "DELETE_USER_ERROR", message),
      };
    }
  }

  async deleteUsers(
    userIds: DatabaseId[],
    optionsOrTenant?: BaseQueryOptions | DatabaseId | null,
  ): Promise<DatabaseResult<{ deletedCount: number }>> {
    try {
      const ids = (userIds || []).filter(Boolean);
      if (ids.length === 0) {
        return { success: true, data: { deletedCount: 0 } };
      }
      const tenantId = this.resolveTenantId(optionsOrTenant);
      const filter = safeQuery({ _id: { $in: ids } } as any, tenantId as string, {
        includeDeleted: true,
      });
      const result = await this.UserModel.deleteMany(filter);
      return { success: true, data: { deletedCount: result.deletedCount } };
    } catch (err) {
      const message = "Error deleting users";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "DELETE_USERS_ERROR", message),
      };
    }
  }

  async getUserById(
    userId: DatabaseId,
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<User | null>> {
    try {
      const filter = safeQuery({ _id: userId } as any, options.tenantId as string, {
        systemScope: options.systemScope,
        bypassSafeQuery: options.bypassSafeQuery,
        includeDeleted: true,
      });

      const user = await this.UserModel.findOne(filter).lean();
      return { success: true, data: user ? this.mapUser(user) : null };
    } catch (err) {
      const message = "Error fetching user by ID";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "GET_USER_BY_ID_ERROR", message),
      };
    }
  }

  async getUserByEmail(
    criteria: { email: string; tenantId?: DatabaseId | null },
    options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<User | null>> {
    try {
      const filter = safeQuery(
        { email: normalizeEmail(criteria.email) } as any,
        criteria.tenantId as string,
        {
          systemScope: options.systemScope,
          bypassSafeQuery: options.bypassSafeQuery,
          includeDeleted: true,
        },
      );
      const user = await this.UserModel.findOne(filter).lean();
      return { success: true, data: user ? this.mapUser(user) : null };
    } catch (err) {
      const message = "Error fetching user by email";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "GET_USER_BY_EMAIL_ERROR", message),
      };
    }
  }
  async deleteSession(
    sessionId: DatabaseId,
    _options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<void>> {
    try {
      const SessionModel =
        this._sessionAdapter?.SessionModel ||
        this._activeConnection?.models?.auth_sessions ||
        mongoose.models.auth_sessions;

      if (!SessionModel) {
        throw new Error("Session model (auth_sessions) not registered");
      }
      await SessionModel.deleteOne({ _id: sessionId });
      return { success: true, data: undefined };
    } catch (err) {
      const message = "Error deleting session";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "DELETE_SESSION_ERROR", message),
      };
    }
  }

  async validateSession(
    sessionId: DatabaseId,
    _options: BaseQueryOptions = {},
  ): Promise<DatabaseResult<User | null>> {
    try {
      // 🛡️ HMR-RESILIENT: Always try to get the model from the live mongoose instance.
      // After Vite full-reload, cached adapter references may be stale.
      let SessionModel = this._sessionAdapter?.SessionModel || mongoose.models.auth_sessions;

      // If model isn't available on mongoose.models, explicitly register the schema.
      // This handles the HMR case where module re-evaluation clears model registrations.
      if (!SessionModel) {
        SessionModel = mongoose.model("auth_sessions", SessionSchema);
      }

      const results = await SessionModel.aggregate([
        {
          $match: {
            _id: sessionId,
            expires: { $gt: new Date() },
          },
        },
        { $limit: 1 },
        {
          $lookup: {
            from: "auth_users",
            localField: "user_id",
            foreignField: "_id",
            as: "user",
          },
        },
        { $unwind: { path: "$user", preserveNullAndEmptyArrays: true } },
      ]).exec();

      if (results.length === 0) return { success: true, data: null };

      const session = results[0];
      return {
        success: true,
        data: session.user ? convertMongoUserToISO(session.user) : null,
      };
    } catch (err) {
      const message = "Session validation failed";
      return {
        success: false,
        message,
        error: createDatabaseError(err, "AUTH_ERROR", message),
      };
    }
  }
}

// ─── Tokens ───────────────────────────────────────────────────────────────────
export const TokenSchema = new Schema(
  {
    _id: { type: String, required: true },
    token: { type: String, required: true, unique: true },
    user_id: { type: String, required: true, ref: "auth_users" },
    email: { type: String, required: true },
    type: { type: String, required: true },
    expires: { type: Date, required: true },
    tenantId: { type: String },
    blocked: { type: Boolean, default: false },
    role: String,
    username: String,
  },
  {
    timestamps: true,
    collection: "auth_tokens",
    _id: false,
  },
);

// TokenSchema.index({ token: 1 }); // Redundant, already part of unique: true in schema
TokenSchema.index({ expires: 1 }, { expireAfterSeconds: 0 });
TokenSchema.index({ tenantId: 1 });

export class TokenAdapter {
  private _TokenModel: Model<Token> | null = null;

  private get TokenModel(): Model<Token> {
    if (!this._TokenModel) {
      this._TokenModel = getOrCreateModel(mongoose, "auth_tokens", TokenSchema);
    }
    return this._TokenModel;
  }

  /**
   * Auth tokens (invite/reset/magic links) must never be stored in plaintext.
   * Mirrors the relational adapter: SHA-256 (lowercase hex) — cross-adapter parity.
   */
  private async _hashToken(token: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(token);
    const hash = await globalThis.crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  /**
   * Explicitly set the model using a specific connection to support isolated adapters.
   */
  public setModel(conn: any) {
    this._TokenModel = getOrCreateModel(conn, "auth_tokens", TokenSchema);
  }

  constructor() {}

  async createToken(data: {
    user_id: DatabaseId;
    email: string;
    expires: ISODateString;
    type: string;
    tenantId?: DatabaseId | null;
    role?: string;
  }): Promise<DatabaseResult<string>> {
    try {
      const tokenValue = generateRandomToken(32);
      const hashedToken = await this._hashToken(tokenValue);
      const Model = this.TokenModel;
      const token = new Model({
        ...data,
        email: normalizeEmail(data.email),
        token: hashedToken,
        _id: generateId(),
      });
      await token.save();
      return { success: true, data: tokenValue };
    } catch (err) {
      const message = "Token creation failed";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "TOKEN_CREATE_ERROR", message },
      };
    }
  }

  async validateToken(
    token: string,
    userId?: DatabaseId,
    type?: string,
    options?: BaseQueryOptions,
  ): Promise<
    DatabaseResult<{
      success: boolean;
      message: string;
      email?: string;
      details?: Token;
    }>
  > {
    try {
      const tenantId = options?.tenantId;
      const hashedToken = await this._hashToken(token);
      const safeOpts = {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      };
      const filter = safeQuery({ token: hashedToken } as any, tenantId as string, safeOpts);
      if (userId) filter.user_id = userId;
      if (type) filter.type = type;

      let found = await this.TokenModel.findOne(filter).lean();

      // Legacy plaintext rows (pre-hash) — accept and migrate on use so the row
      // is no longer at rest in plaintext.
      if (!found && hashedToken !== token) {
        const legacyFilter = safeQuery({ token } as any, tenantId as string, safeOpts);
        if (userId) legacyFilter.user_id = userId;
        if (type) legacyFilter.type = type;
        const legacy = await this.TokenModel.findOne(legacyFilter).lean();
        if (legacy) {
          await this.TokenModel.updateOne({ _id: legacy._id }, { $set: { token: hashedToken } });
          found = { ...legacy, token: hashedToken };
        }
      }

      if (!found || found.blocked || new Date(found.expires) < new Date()) {
        return {
          success: false,
          message: "Invalid or expired token",
          error: {
            code: "TOKEN_INVALID",
            message: "Token not found or expired",
          },
        };
      }
      return {
        success: true,
        data: {
          success: true,
          message: "Valid",
          email: found.email,
          details: found as any,
        },
      };
    } catch (err) {
      const message = "Token validation error";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "TOKEN_VALIDATE_ERROR", message },
      };
    }
  }

  async consumeToken(
    token: string,
    userId: DatabaseId | undefined,
    type: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ status: boolean; message: string; code?: string }>> {
    if (typeof type !== "string" || type.trim().length === 0) {
      return {
        success: false,
        message: "Token type is required",
        error: { code: "TOKEN_TYPE_REQUIRED", message: "Token type is required" },
      };
    }
    try {
      const tenantId = options?.tenantId;
      const hashedToken = await this._hashToken(token);
      const safeOpts = {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      };
      // Atomic findOneAndDelete fixes TOCTOU race condition
      const filter = safeQuery({ token: hashedToken } as any, tenantId as string, safeOpts);
      if (userId) filter.user_id = userId;
      filter.type = type;

      // Only claim non-expired tokens (expiry must be in the claim filter)
      const claimFilter = {
        ...filter,
        expires: { $gt: new Date() },
        blocked: { $ne: true },
      };
      let found = await this.TokenModel.findOneAndDelete(claimFilter).lean();

      // Legacy plaintext rows (pre-hash) — claim the same way; deletion removes the
      // plaintext-at-rest row entirely, so no migrate-on-use is needed here.
      if (!found && hashedToken !== token) {
        const legacyFilter = safeQuery({ token } as any, tenantId as string, safeOpts);
        if (userId) legacyFilter.user_id = userId;
        legacyFilter.type = type;
        found = await this.TokenModel.findOneAndDelete({
          ...legacyFilter,
          expires: { $gt: new Date() },
          blocked: { $ne: true },
        }).lean();
      }

      if (found) {
        // Shape parity with RelationalAuthModule.consumeToken: the facade
        // (`Auth.consumeToken`) reads `data.status`, so a Mongo claim must
        // return `{ status: true }` — returning a bare `success: true` with no
        // payload used to be misread as "Failed to consume token".
        return { success: true, data: { status: true, message: "Consumed", code: undefined } };
      }

      // Diagnose: missing vs expired vs blocked (hashed first, then legacy)
      let existing = await this.TokenModel.findOne(filter).lean();
      if (!existing && hashedToken !== token) {
        const legacyFilter = safeQuery({ token } as any, tenantId as string, safeOpts);
        if (userId) legacyFilter.user_id = userId;
        legacyFilter.type = type;
        existing = await this.TokenModel.findOne(legacyFilter).lean();
      }
      if (!existing) {
        return {
          success: false,
          message: "Token not found",
          error: { code: "TOKEN_NOT_FOUND", message: "Token not found" },
        };
      }
      if (existing.blocked) {
        return {
          success: false,
          message: "Token is blocked",
          error: { code: "TOKEN_BLOCKED", message: "Token is blocked" },
        };
      }
      if (new Date(existing.expires) < new Date()) {
        return {
          success: false,
          message: "Token has expired. Request a new reset link.",
          error: { code: "TOKEN_EXPIRED", message: "Token has expired" },
        };
      }
      return {
        success: false,
        message: "Invalid or expired token",
        error: { code: "TOKEN_INVALID", message: "Token not found or expired" },
      };
    } catch (err) {
      const message = "Token consumption error";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "TOKEN_CONSUME_ERROR", message },
      };
    }
  }

  async getTokenByValue(
    token: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Token | null>> {
    try {
      const tenantId = options?.tenantId;
      const hashedToken = await this._hashToken(token);
      const safeOpts = {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      };
      const filter = safeQuery({ token: hashedToken } as any, tenantId as string, safeOpts);
      let found = await this.TokenModel.findOne(filter).lean();

      // Legacy plaintext rows (pre-hash) — accept and migrate on use.
      // Skip when `token` is already a SHA-256 digest: the admin list exposes the
      // *hashed* value, and this plaintext lookup would otherwise match the stored
      // hash and treat it as a valid token (breaking the "hashed value → 404"
      // contract pinned by tests/integration/api/token.test.ts). Plaintext tokens
      // are base62 (uppercase+lowercase+digits), so a 64-char lowercase hex input
      // is unambiguously an already-hashed value, never a legacy plaintext row.
      if (!found && !/^[0-9a-f]{64}$/.test(token)) {
        const legacyFilter = safeQuery({ token } as any, tenantId as string, safeOpts);
        const legacy = await this.TokenModel.findOne(legacyFilter).lean();
        if (legacy) {
          await this.TokenModel.updateOne({ _id: legacy._id }, { $set: { token: hashedToken } });
          found = { ...legacy, token: hashedToken };
        }
      }
      return { success: true, data: found as Token | null };
    } catch (err) {
      return {
        success: false,
        message: "Error getting token",
        error: { code: "TOKEN_GET_ERROR", message: String(err) },
      };
    }
  }

  async getTokenById(
    tokenId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Token | null>> {
    try {
      const tenantId = options?.tenantId;
      const filter = safeQuery({ _id: tokenId } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const found = await this.TokenModel.findOne(filter).lean();
      return { success: true, data: found as Token | null };
    } catch (err) {
      return {
        success: false,
        message: "Error getting token",
        error: { code: "TOKEN_GET_ERROR", message: String(err) },
      };
    }
  }

  async getAllTokens(
    options?: BaseQueryOptions,
    filter: any = {},
  ): Promise<DatabaseResult<Token[]>> {
    try {
      const tenantId = options?.tenantId;
      const safeFilter = safeQuery(filter, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const tokens = await this.TokenModel.find(safeFilter).lean();
      return { success: true, data: tokens as Token[] };
    } catch (err) {
      const message = "Error getting tokens";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "TOKEN_GET_ERROR", message },
      };
    }
  }

  async updateToken(
    tokenId: DatabaseId,
    tokenData: Partial<Token>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Token>> {
    try {
      const tenantId = options?.tenantId;
      const filter = safeQuery({ _id: tokenId } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });

      // Prevent token value from being updated
      const { token: _, ...validUpdates } = tokenData;

      const res = await this.TokenModel.findOneAndUpdate(filter, validUpdates, {
        returnDocument: "after",
      }).lean();
      if (!res) throw new Error("Token not found");
      return { success: true, data: res as Token };
    } catch (err) {
      const message = "Error updating token";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "TOKEN_UPDATE_ERROR", message },
      };
    }
  }

  async deleteTokens(
    tokenIds: DatabaseId[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ deletedCount: number }>> {
    try {
      const tenantId = options?.tenantId;
      const filter = safeQuery({ _id: { $in: tokenIds } } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const res = await this.TokenModel.deleteMany(filter);
      return { success: true, data: { deletedCount: res.deletedCount } };
    } catch (err) {
      return {
        success: false,
        message: "Error deleting tokens",
        error: { code: "TOKEN_DELETE_ERROR", message: String(err) },
      };
    }
  }

  async blockTokens(
    tokenIds: DatabaseId[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    try {
      const tenantId = options?.tenantId;
      const filter = safeQuery({ _id: { $in: tokenIds } } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const res = await this.TokenModel.updateMany(filter, { blocked: true });
      return { success: true, data: { modifiedCount: res.modifiedCount } };
    } catch (err) {
      return {
        success: false,
        message: "Error blocking tokens",
        error: { code: "TOKEN_BLOCK_ERROR", message: String(err) },
      };
    }
  }

  async unblockTokens(
    tokenIds: DatabaseId[],
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ modifiedCount: number }>> {
    try {
      const tenantId = options?.tenantId;
      const filter = safeQuery({ _id: { $in: tokenIds } } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const res = await this.TokenModel.updateMany(filter, { blocked: false });
      return { success: true, data: { modifiedCount: res.modifiedCount } };
    } catch (err) {
      return {
        success: false,
        message: "Error unblocking tokens",
        error: { code: "TOKEN_UNBLOCK_ERROR", message: String(err) },
      };
    }
  }

  async deleteExpiredTokens(): Promise<DatabaseResult<number>> {
    try {
      const res = await this.TokenModel.deleteMany({
        expires: { $lt: new Date() },
      } as any);
      return { success: true, data: res.deletedCount };
    } catch (err) {
      return {
        success: false,
        message: "Error deleting expired tokens",
        error: { code: "TOKEN_CLEANUP_ERROR", message: String(err) },
      };
    }
  }
}

// ─── API Keys ─────────────────────────────────────────────────────────────────
export const ApiKeySchema = new Schema(
  {
    _id: { type: String, required: true },
    name: { type: String, required: true },
    hash: { type: String, required: true, unique: true },
    prefix: { type: String, required: true },
    userId: { type: String, required: true, ref: "auth_users" },
    scopes: [{ type: String }],
    permissions: [{ type: String }],
    revoked: { type: Boolean, default: false },
    usageCount: { type: Number, default: 0 },
    lastUsedAt: { type: Date },
    lastUsedIp: { type: String },
    expiresAt: { type: Date },
    tenantId: { type: String },
  },
  {
    timestamps: true,
    collection: "auth_api_keys",
    _id: false,
  },
);

ApiKeySchema.index({ hash: 1 }, { unique: true });
ApiKeySchema.index({ tenantId: 1 });
ApiKeySchema.index({ tenantId: 1, hash: 1 });

export class ApiKeyAdapter {
  private _ApiKeyModel: Model<ApiKey> | null = null;

  private get ApiKeyModel(): Model<ApiKey> {
    if (!this._ApiKeyModel) {
      this._ApiKeyModel = getOrCreateModel(mongoose, "auth_api_keys", ApiKeySchema);
    }
    return this._ApiKeyModel;
  }

  public setModel(conn: any) {
    this._ApiKeyModel = getOrCreateModel(conn, "auth_api_keys", ApiKeySchema);
  }

  constructor() {}

  async createApiKey(
    apiKeyData: Partial<ApiKey>,
    _options?: BaseQueryOptions,
  ): Promise<DatabaseResult<ApiKey>> {
    try {
      const id = apiKeyData._id || generateId();
      const Model = this.ApiKeyModel;
      const apiKey = new Model({
        ...apiKeyData,
        _id: id,
      });
      await apiKey.save();
      return { success: true, data: apiKey.toObject() as ApiKey };
    } catch (err) {
      const message = "API Key creation failed";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "API_KEY_CREATE_ERROR", message },
      };
    }
  }

  async getApiKey(
    hash: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<ApiKey | null>> {
    try {
      const tenantId = options?.tenantId;
      const filter = safeQuery({ hash } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const found = await this.ApiKeyModel.findOne(filter).lean();
      return { success: true, data: found as ApiKey | null };
    } catch (err) {
      const message = "Error getting API key";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "API_KEY_GET_ERROR", message },
      };
    }
  }

  async getApiKeyById(
    id: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<ApiKey | null>> {
    try {
      const tenantId = options?.tenantId;
      const filter = safeQuery({ _id: id } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const found = await this.ApiKeyModel.findOne(filter).lean();
      return { success: true, data: (found as ApiKey) || null };
    } catch (err) {
      const message = "Error getting API key by id";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "API_KEY_GET_BY_ID_ERROR", message },
      };
    }
  }

  async listApiKeys(
    filter: { userId?: DatabaseId; tenantId?: DatabaseId | null } = {},
    options?: { limit?: number; skip?: number } & BaseQueryOptions,
  ): Promise<DatabaseResult<ApiKey[]>> {
    try {
      const query: Record<string, unknown> = { revoked: { $ne: true } };
      if (filter.userId) query.userId = filter.userId;
      const resolvedTenantId = filter.tenantId !== undefined ? filter.tenantId : options?.tenantId;
      const safeFilter = safeQuery(query, resolvedTenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });

      let q = this.ApiKeyModel.find(safeFilter).sort({ createdAt: -1 });
      if (options?.skip) q = q.skip(options.skip);
      if (options?.limit) q = q.limit(options.limit);

      const rows = await q.lean();
      return { success: true, data: rows as ApiKey[] };
    } catch (err) {
      const message = "Error listing API keys";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "API_KEY_LIST_ERROR", message },
      };
    }
  }

  async revokeApiKey(id: DatabaseId, options?: BaseQueryOptions): Promise<DatabaseResult<void>> {
    try {
      const tenantId = options?.tenantId;
      const filter = safeQuery({ _id: id } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const res = await this.ApiKeyModel.findOneAndUpdate(
        filter,
        { revoked: true },
        { returnDocument: "after" },
      ).lean();
      if (!res) throw new Error("API Key not found");
      return { success: true, data: undefined };
    } catch (err) {
      const message = "Error revoking API key";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "API_KEY_REVOKE_ERROR", message },
      };
    }
  }

  async updateApiKeyUsage(
    id: DatabaseId,
    ip?: string,
    options?: BaseQueryOptions,
    usage?: ApiKeyUsageUpdate,
  ): Promise<DatabaseResult<void>> {
    try {
      const tenantId = options?.tenantId;
      const filter = safeQuery({ _id: id } as any, tenantId as string, {
        includeDeleted: true,
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });
      const res = await this.ApiKeyModel.findOneAndUpdate(
        filter,
        {
          $set: { lastUsedAt: usage?.lastUsedAt ?? new Date(), lastUsedIp: ip || null },
          $inc: { usageCount: usage?.usageCount ?? 1 },
        },
        { returnDocument: "after" },
      ).lean();
      if (!res) throw new Error("API Key not found");
      return { success: true, data: undefined };
    } catch (err) {
      const message = "Error updating API key usage";
      logger.error(message, err);
      return {
        success: false,
        message,
        error: { code: "API_KEY_USAGE_UPDATE_ERROR", message },
      };
    }
  }
}

// ─── Auth Module ──────────────────────────────────────────────────────────────
/** Helper to get or create the Role model idempotently. */
function getRoleModel(conn: Connection | typeof mongoose) {
  return getOrCreateModel<Role>(conn, "auth_roles", roleSchema);
}

export class MongoAuthModule extends DatabaseModule<MongoAdapterCore> implements IAuthAdapter {
  private readonly userAdapter: UserAdapter;
  private readonly sessionAdapter: SessionAdapter;
  private readonly tokenAdapter: TokenAdapter;
  private readonly apiKeyAdapter: ApiKeyAdapter;

  constructor(adapter: MongoAdapterCore) {
    super(adapter);
    this.userAdapter = new UserAdapter();
    this.sessionAdapter = new SessionAdapter();
    // Standalone MongoDB has no transactions — surface that so rotation degrades
    // to sequential writes instead of throwing out of `startSession()`.
    this.sessionAdapter.setTransactionSupport(adapter.capabilities?.supportsTransactions === true);
    this.tokenAdapter = new TokenAdapter();
    this.apiKeyAdapter = new ApiKeyAdapter();
    this.userAdapter.setSessionAdapter(this.sessionAdapter);
  }

  private get activeConnection(): any {
    return this.adapter.connection || mongoose;
  }

  async setupAuthModels(): Promise<void> {
    const conn = this.activeConnection;
    // Capabilities are detected at connect time; keep the session adapter in sync.
    this.sessionAdapter.setTransactionSupport(
      this.adapter.capabilities?.supportsTransactions === true,
    );
    this.userAdapter.setModel(conn);
    this.sessionAdapter.setModel(conn);
    this.tokenAdapter.setModel(conn);
    this.apiKeyAdapter.setModel(conn);

    if (!conn.models["auth_users"]) conn.model("auth_users", UserSchema);
    if (!conn.models["auth_sessions"]) conn.model("auth_sessions", SessionSchema);
    if (!conn.models["auth_tokens"]) conn.model("auth_tokens", TokenSchema);
  }

  // ─── User Management ──────────────────────────────────────────────────────────
  createUser(userData: Partial<User>, options?: BaseQueryOptions) {
    return this.userAdapter.createUser(userData, options);
  }
  updateUserAttributes(
    userId: DatabaseId,
    updates: Partial<User>,
    options?: BaseQueryOptions & { allowPrivilegeEscalation?: boolean },
  ) {
    return this.userAdapter.updateUserAttributes(userId, updates, options);
  }
  deleteUser(userId: DatabaseId, options?: BaseQueryOptions) {
    return this.userAdapter.deleteUser(userId, options);
  }
  getUserById(userId: DatabaseId, options?: BaseQueryOptions) {
    return this.userAdapter.getUserById(userId, options);
  }
  getUserByEmail(
    criteria: { email: string; tenantId?: DatabaseId | null },
    options?: BaseQueryOptions,
  ) {
    return this.userAdapter.getUserByEmail(criteria, options);
  }
  getAllUsers(options?: PaginationOptions, dbOptions?: BaseQueryOptions) {
    return this.userAdapter.getAllUsers(options, dbOptions);
  }
  getUserCount(filter?: Record<string, unknown>, options?: BaseQueryOptions) {
    return this.userAdapter.getUserCount(filter, options);
  }
  deleteUsers(userIds: DatabaseId[], options?: BaseQueryOptions) {
    return this.userAdapter.deleteUsers(userIds, options);
  }
  blockUsers(userIds: DatabaseId[], options?: BaseQueryOptions) {
    return this.userAdapter.blockUsers(userIds, options);
  }
  unblockUsers(userIds: DatabaseId[], options?: BaseQueryOptions) {
    return this.userAdapter.unblockUsers(userIds, options);
  }

  // ─── Combined User + Session Operations ───────────────────────────────────────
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
    try {
      const userResult = await this.userAdapter.createUser(userData, options);
      if (!userResult.success) {
        return userResult as any;
      }

      const sessionResult = await this.sessionAdapter.createSession({
        user_id: userResult.data._id,
        expires: sessionData.expires,
        tenantId: sessionData.tenantId,
        amr: sessionData.amr ?? ["pwd"],
        ...(sessionData.mfaVerifiedAt ? { mfaVerifiedAt: sessionData.mfaVerifiedAt } : {}),
      });

      if (!sessionResult.success) {
        await this.userAdapter.deleteUser(userResult.data._id, {
          tenantId: sessionData.tenantId,
        });
        return sessionResult as any;
      }

      return {
        success: true,
        data: {
          user: userResult.data,
          session: sessionResult.data,
        },
      };
    } catch (err) {
      const message = `Error in createUserAndSession: ${String(err)}`;
      return {
        success: false,
        message,
        error: { code: "CREATE_USER_AND_SESSION_ERROR", message },
      };
    }
  }

  async deleteUserAndSessions(
    userId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ deletedUser: boolean; deletedSessionCount: number }>> {
    try {
      const tenantId = options?.tenantId;
      let deletedSessionCount = 0;
      const activeSessions = await this.sessionAdapter.getActiveSessions(userId, tenantId);
      if (activeSessions.success && activeSessions.data) {
        deletedSessionCount = activeSessions.data.length;
      }

      await this.sessionAdapter.invalidateAllUserSessions(userId, tenantId);
      const userResult = await this.userAdapter.deleteUser(userId, options);

      if (!userResult.success) {
        return userResult as any;
      }

      return {
        success: true,
        data: {
          deletedUser: true,
          deletedSessionCount,
        },
      };
    } catch (err) {
      const message = `Error in deleteUserAndSessions: ${String(err)}`;
      return {
        success: false,
        message,
        error: { code: "DELETE_USER_AND_SESSIONS_ERROR", message },
      };
    }
  }

  // ─── Session Management ───────────────────────────────────────────────────────
  createSession(sessionData: {
    user_id: DatabaseId;
    expires: ISODateString;
    tenantId?: DatabaseId | null;
    userAgent?: string;
    deviceId?: string;
    ipAddress?: string;
    amr?: string[];
    mfaVerifiedAt?: ISODateString;
  }) {
    // Parity with RelationalAuthModule.createSession: a plain session (no AMR
    // supplied) must not be stamped with a fabricated `["pwd"]`. The `["pwd"]`
    // default belongs to the login path (`createUserAndSession`), where a password
    // proof is implied; `createSession` is a lower-level call and leaves AMR unset.
    return this.sessionAdapter.createSession({
      ...sessionData,
      amr: sessionData.amr,
    });
  }
  updateSessionExpiry(sessionId: DatabaseId, expires: ISODateString, options?: BaseQueryOptions) {
    return this.sessionAdapter.updateSessionExpiry(
      sessionId,
      expires,
      options?.tenantId ?? undefined,
    );
  }
  deleteSession(sessionId: DatabaseId, options?: BaseQueryOptions) {
    return this.sessionAdapter.deleteSession(sessionId, options?.tenantId ?? undefined);
  }
  deleteExpiredSessions() {
    return this.sessionAdapter.deleteExpiredSessions();
  }
  validateSession(sessionId: DatabaseId, options?: BaseQueryOptions) {
    return this.userAdapter.validateSession(sessionId, options);
  }
  invalidateAllUserSessions(userId: DatabaseId, options?: BaseQueryOptions) {
    return this.sessionAdapter.invalidateAllUserSessions(userId, options);
  }
  getActiveSessions(userId: DatabaseId, options?: BaseQueryOptions) {
    return this.sessionAdapter.getActiveSessions(userId, options);
  }
  getAllActiveSessions(options?: BaseQueryOptions) {
    return this.sessionAdapter.getAllActiveSessions(options);
  }
  getSessionTokenData(sessionId: DatabaseId) {
    return this.sessionAdapter.getSessionTokenData(sessionId);
  }
  rotateToken(oldToken: string, expires: ISODateString): Promise<DatabaseResult<string>> {
    return this.sessionAdapter.rotateToken(oldToken as DatabaseId, expires);
  }
  async cleanupRotatedSessions(): Promise<DatabaseResult<number>> {
    return { success: true, data: 0 };
  }

  // ─── Token Management ─────────────────────────────────────────────────────────
  createToken(tokenData: Partial<Token>) {
    return this.tokenAdapter.createToken(
      tokenData as {
        user_id: DatabaseId;
        email: string;
        expires: ISODateString;
        type: string;
        tenantId?: DatabaseId | null;
        role?: string;
      },
    );
  }
  validateToken(token: string, userId?: DatabaseId, type?: string, options?: BaseQueryOptions) {
    return this.tokenAdapter.validateToken(token, userId, type, options);
  }
  consumeToken(
    token: string,
    userId: DatabaseId | undefined,
    type: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<{ status: boolean; message: string; code?: string }>> {
    return this.tokenAdapter.consumeToken(token, userId, type, options);
  }
  getTokenByValue(token: string, options?: BaseQueryOptions) {
    return this.tokenAdapter.getTokenByValue(token, options);
  }
  getTokenData(
    token: string,
    _userId?: DatabaseId,
    _type?: string,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Token | null>> {
    // Delegates to the token adapter's hashed-by-value read path, which already
    // applies tenant scoping and the legacy plaintext fallback. No Mongo callers
    // currently rely on userId/type narrowing in this read-only lookup.
    return this.tokenAdapter.getTokenByValue(token, options);
  }
  getTokenById(tokenId: DatabaseId, options?: BaseQueryOptions) {
    return this.tokenAdapter.getTokenById(tokenId, options);
  }
  deleteExpiredTokens() {
    return this.tokenAdapter.deleteExpiredTokens();
  }
  getAllTokens(options?: BaseQueryOptions & PaginationOptions) {
    return this.tokenAdapter.getAllTokens(options);
  }
  updateToken(tokenId: DatabaseId, updates: Partial<Token>, options?: BaseQueryOptions) {
    return this.tokenAdapter.updateToken(tokenId, updates, options);
  }
  deleteToken(tokenId: DatabaseId, options?: BaseQueryOptions) {
    return this.tokenAdapter.deleteTokens([tokenId], options);
  }
  deleteTokens(tokenIds: DatabaseId[], options?: BaseQueryOptions) {
    return this.tokenAdapter.deleteTokens(tokenIds, options);
  }
  blockTokens(tokenIds: DatabaseId[], options?: BaseQueryOptions) {
    return this.tokenAdapter.blockTokens(tokenIds, options);
  }
  unblockTokens(tokenIds: DatabaseId[], options?: BaseQueryOptions) {
    return this.tokenAdapter.unblockTokens(tokenIds, options);
  }

  // ─── API Key Management ───────────────────────────────────────────────────────
  createApiKey(keyData: Partial<ApiKey>, options?: BaseQueryOptions) {
    return this.apiKeyAdapter.createApiKey(keyData, options);
  }
  getApiKey(keyHash: string, options?: BaseQueryOptions) {
    return this.apiKeyAdapter.getApiKey(keyHash, options);
  }
  getApiKeyById(id: DatabaseId, options?: BaseQueryOptions) {
    return this.apiKeyAdapter.getApiKeyById(id, options);
  }
  listApiKeys(options?: BaseQueryOptions) {
    return this.apiKeyAdapter.listApiKeys(options);
  }
  revokeApiKey(id: DatabaseId, options?: BaseQueryOptions) {
    return this.apiKeyAdapter.revokeApiKey(id, options);
  }
  updateApiKeyUsage(
    id: DatabaseId,
    ip?: string,
    options?: BaseQueryOptions,
    usage?: ApiKeyUsageUpdate,
  ) {
    return this.apiKeyAdapter.updateApiKeyUsage(id, ip, options, usage);
  }

  // ─── Role Management ──────────────────────────────────────────────────────────
  async createRole(role: Role): Promise<DatabaseResult<Role>> {
    try {
      const ROLE_MODEL = getRoleModel(this.activeConnection);
      const res = await ROLE_MODEL.findOneAndUpdate(
        { _id: role._id, tenantId: role.tenantId as any },
        { $set: role },
        { upsert: true, returnDocument: "after" },
      ).lean<Role>();
      // New role → live sessions must re-resolve their mask (see
      // permission-epoch.server.ts). Best-effort: the write already succeeded.
      await publishPermissionEpoch().catch(() => {});

      return { success: true, data: res };
    } catch (err) {
      return {
        success: false,
        message: "Role creation failed",
        error: { code: "ROLE_ERROR", message: String(err) },
      };
    }
  }

  async getAllRoles(options?: BaseQueryOptions): Promise<Role[]> {
    try {
      const ROLE_MODEL = getRoleModel(this.activeConnection);
      const filter = safeQuery({}, options?.tenantId as string, {
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });

      return await ROLE_MODEL.find(filter).lean<Role[]>();
    } catch {
      return [];
    }
  }

  async getRoleById(
    roleId: DatabaseId,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Role | null>> {
    try {
      const ROLE_MODEL = getRoleModel(this.activeConnection);
      const filter = safeQuery({ _id: roleId } as any, options?.tenantId as string, {
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });

      const role = await ROLE_MODEL.findOne(filter).lean<Role>();
      return { success: true, data: role || null };
    } catch (err) {
      return {
        success: false,
        message: "Get role failed",
        error: { code: "ROLE_ERROR", message: String(err) },
      };
    }
  }

  async getRoleCount(
    filter?: Record<string, unknown>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<number>> {
    try {
      const ROLE_MODEL = getRoleModel(this.activeConnection);
      const safeFilter = safeQuery(filter || {}, options?.tenantId as string, {
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });

      const count = await ROLE_MODEL.countDocuments(safeFilter);
      return { success: true, data: count };
    } catch (err) {
      return {
        success: false,
        message: "Count roles failed",
        error: { code: "ROLE_ERROR", message: String(err) },
      };
    }
  }

  async updateRole(
    roleId: DatabaseId,
    roleData: Partial<Role>,
    options?: BaseQueryOptions,
  ): Promise<DatabaseResult<Role>> {
    try {
      const ROLE_MODEL = getRoleModel(this.activeConnection);
      const filter = safeQuery({ _id: roleId } as any, options?.tenantId as string, {
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });

      const res = await ROLE_MODEL.findOneAndUpdate(
        filter,
        { $set: roleData },
        { returnDocument: "after" },
      ).lean<Role>();
      if (!res) throw new Error("Role not found");
      await publishPermissionEpoch().catch(() => {});
      return { success: true, data: res };
    } catch (err) {
      return {
        success: false,
        message: "Update role failed",
        error: { code: "ROLE_ERROR", message: String(err) },
      };
    }
  }

  async deleteRole(roleId: DatabaseId, options?: BaseQueryOptions): Promise<DatabaseResult<void>> {
    try {
      const ROLE_MODEL = getRoleModel(this.activeConnection);
      const filter = safeQuery({ _id: roleId } as any, options?.tenantId as string, {
        systemScope: options?.systemScope,
        bypassSafeQuery: options?.bypassSafeQuery,
      });

      await ROLE_MODEL.deleteOne(filter);
      await publishPermissionEpoch().catch(() => {});
      return { success: true, data: undefined };
    } catch (err) {
      return {
        success: false,
        message: "Delete role failed",
        error: { code: "ROLE_ERROR", message: String(err) },
      };
    }
  }
}
