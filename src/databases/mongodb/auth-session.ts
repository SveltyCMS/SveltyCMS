/**
 * @file src/databases/mongodb/models/auth-session.ts
 * @description MongoDB adapter for session-related operations.
 */

import type { Session } from "@src/databases/auth/types";
import type {
  DatabaseId,
  DatabaseResult,
  ISODateString,
  BaseQueryOptions,
} from "@src/databases/db-interface";
import mongoose, { Schema, type Model } from "mongoose";
import { generateId, getOrCreateModel, convertMongoSessionToISO } from "./mongodb-utils";
import { safeQuery } from "@src/utils/security/safe-query";
import { logger } from "@src/utils/logger";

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
