/**
 * @file src/databases/auth/types.ts
 * @description Core types and enums for the authentication system
 *
 * This file contains the core type definitions and enums that are used
 * throughout the authentication system to avoid circular imports.
 */

import type { ISODateString, DatabaseId, FieldDefinition, BaseEntity } from "@src/content/types";

// Re-export client-safe constants from the dedicated file
// This preserves backward compatibility for all existing server-side consumers
export { PermissionAction, PermissionType } from "./permission-constants";
export type {
  PermissionAction as PermissionActionType,
  PermissionType as PermissionTypeType,
} from "./permission-constants";

// User Interface
export interface User extends BaseEntity {
  activeSessions?: number; // Number of active sessions
  avatar?: string; // URL of the user's avatar image
  backupCodes?: string[]; // Array of hashed backup codes for 2FA recovery
  blocked?: boolean; // Indicates if the user is blocked
  email: string; // Email address of the user
  emailVerified?: boolean; // Indicates if the user's email address has been verified
  expiresAt?: ISODateString; // When the reset token expires (ISO date string)
  failedAttempts?: number; // Tracks the number of consecutive failed login attempts
  firstName?: string; // First name of the user
  googleRefreshToken?: string | null; // Stores the refresh token from Google OAuth for token revocation on logout.
  id?: DatabaseId; // Alias for _id, used in some contexts
  is2FAEnabled?: boolean; // Indicates if the user has enabled two-factor authentication
  isAdmin?: boolean; // Indicates if the user has admin privileges
  /** Virtual user marker set by API-key authentication (no persisted user row). */
  isApiKey?: boolean;
  /** Virtual user marker set by website-token authentication (no persisted user row). */
  isApiToken?: boolean;
  isRegistered?: boolean; // Indicates if the user has completed registration
  last2FAVerification?: ISODateString; // Timestamp of last successful 2FA verification
  lastAccess?: ISODateString; // Last access timestamp
  lastActiveAt?: ISODateString; // The last time the user was active (ISO date string)
  lastAuthMethod?: string; // The last authentication method used by the user
  lastName?: string; // Last name of the user
  locale?: string; // Locale of the user
  lockoutUntil?: ISODateString | null; // Time until which the user is locked out of their account (ISO date string)
  password?: string; // Hashed password of the user
  permissions: string[]; // Set of permissions associated with the user
  preferences?: {
    rtc?: {
      enabled?: boolean; // Master switch
      sound?: boolean;
    };
    theme?: {
      density?: "compact" | "cozy" | "spacious";
      variant?: "flat" | "bordered" | "elevated";
      reducedMotion?: boolean;
      highContrast?: boolean;
      layoutState?: Record<string, "full" | "hidden">;
    };
    auth?: {
      passkeyEnabled?: boolean;
      magicLinkEnabled?: boolean;
      oauthEnabled?: boolean;
    };
  };
  resetRequestedAt?: ISODateString; // The last time the user requested a password reset (ISO date string)
  resetToken?: string; // Token for resetting the user's password
  role: string; // Role of the user (e.g., admin, developer, editor, user)
  roleIds?: DatabaseId[]; // Array of role IDs associated with the user
  samlId?: string; // Unique identifier from SAML Identity Provider (IdP)
  samlProvider?: string; // Identifier for the SAML Identity Provider (IdP)
  totpSecret?: string; // TOTP secret for 2FA (base32 encoded, or AES-256-GCM encrypted envelope)
  twoFactorPending?: boolean; // Indicates a 2FA setup is in progress (secret stored, not yet verified)
  twoFactorTrustedDevices?: string[]; // Array of trusted device fingerprints (max 5)
  username?: string; // Username of the user
  authenticators?: Authenticator[]; // WebAuthn/Passkey credentials
}

export interface Authenticator {
  credentialID: string; // Base64URL encoded unique ID
  credentialPublicKey: string; // Base64URL encoded public key
  counter: number; // Signature counter
  credentialDeviceType: string; // e.g. single-device or multi-device
  credentialBackedUp: boolean; // Whether the credential has been backed up
  transports?: string[]; // Optional transport mediums
  createdAt: string; // ISO date string
}

// Role Interface
export interface Role {
  _id: DatabaseId; // Unique identifier for the role
  color?: string; // Optional color for the role (e.g., for UI display)
  description?: string; // Optional description of the role
  groupName?: string; // Optional group name associated with the role
  icon?: string; // Optional icon for the role (e.g., for UI display)
  isAdmin?: boolean; // Indicates if the role has admin privileges
  isNative?: boolean; // Indicates if the role is a system-native role
  isDeleted?: boolean; // Soft delete flag
  name: string; // Name of the role
  permissions: string[]; // Array of permission IDs associated with the role
  mfaRequired?: boolean; // When true, users with this role MUST have 2FA/MFA enrolled and verified
  tenantId?: DatabaseId | null; // Optional tenant identifier for multi-tenant installations
  createdAt?: ISODateString; // When the role was created
  updatedAt?: ISODateString; // When the role was last updated
}

export interface Permission {
  _id: DatabaseId; // Use _id for a unique identifier
  action: import("./permission-constants").PermissionAction; // Use the PermissionAction type
  contextId?: string; // Identifier for the context in which the permission is used (optional)
  description?: string; // Optional description for the permission
  name: string; // Display name of the permission
  type: import("./permission-constants").PermissionType; // Type of the permission context, e.g., "system", "collection"
}

// RolePermissions Interface
export interface RolePermissions {
  [role: string]: {
    create?: boolean;
    read?: boolean;
    write?: boolean;
    delete?: boolean;
    manage?: boolean;
  };
}

// Session Interface
export interface Session {
  _id: DatabaseId; // Unique identifier for the session
  expires: ISODateString; // When the session expires (ISO date string)
  rotated?: boolean; // Flag to mark rotated sessions
  rotatedTo?: DatabaseId; // ID of the new session this was rotated to
  tenantId?: DatabaseId | null; // Identifier for the tenant the session belongs to (in multi-tenant mode)
  user_id: DatabaseId; // The ID of the user who owns the session
  userAgent?: string; // User-Agent string captured at session creation (device tracking)
  deviceId?: string; // Stable per-device id (client-generated, localStorage) — precise device grouping
  ipAddress?: string; // IP address captured at session creation (security auditing)
  lastActiveAt?: ISODateString; // Last time this session was actively used
  amr?: string[]; // Authentication Method References (e.g. ["pwd"], ["pwd", "mfa"], ["webauthn"])
  mfaVerifiedAt?: ISODateString; // When MFA was successfully verified for this session
  permMask?: string; // 64-bit permission bitset hex string ("0x...") for fast verification
  permRev?: number; // Active permission revision epoch for atomic cache invalidation
}

// Session Metadata & Data for AMR tracking & bitmask security
export interface SessionMetadata {
  amr?: string[];
  mfaVerifiedAt?: ISODateString;
  permMask?: string | bigint;
  permRev?: number;
  issuedAtMs?: number;
}

export interface SessionData {
  user: User;
  amr?: string[];
  mfaVerifiedAt?: ISODateString;
  permMask?: bigint;
  permRev?: number;
  issuedAtMs?: number;
}

// Token Interface
export interface Token {
  _id: DatabaseId; // Unique identifier for the token
  blocked?: boolean; // Whether the token is blocked
  consumed?: boolean; // Whether the token has been used
  createdAt?: ISODateString; // When the token was created
  email: string; // Email associated with the token
  expires: ISODateString; // When the session expires (ISO date string)
  role?: string; // Role associated with the token
  tenantId?: DatabaseId | null; // Tenant ID for multi-tenancy support
  token: string; // The token string
  type: string; // Type of the token (e.g., 'create', 'register', 'reset')
  updatedAt?: ISODateString; // When the token was last updated
  user_id: DatabaseId; // The ID of the user who owns the token
  username?: string; // Username associated with the token
}

// API Key Types
export type ApiKeyScope =
  | "content:read"
  | "content:write"
  | "content:delete"
  | "media:read"
  | "media:write"
  | "graphql"
  | "users:read"
  | "users:write"
  | "webhooks"
  // Plugin-issued scopes (WebMCP OAuth client credentials). The auth hook maps
  // `:read`/`:write` suffixes onto GET/HEAD versus mutating methods.
  | "webmcp:read"
  | "webmcp:write";

export interface ApiKey {
  _id: DatabaseId; // Unique identifier for the API key
  createdAt: ISODateString; // When the key was created
  expiresAt?: ISODateString; // Optional expiration
  hash: string; // SHA-256 hashed full key for secure storage
  lastUsedAt?: ISODateString; // Timestamp of last usage
  lastUsedIp?: string; // IP address of last usage
  name: string; // Human-readable name (e.g., "Production CMS frontend")
  permissions: string[]; // Generic permission bitset from existing system
  prefix: string; // First 12 chars for UI display (e.g., "sck_a1b2c3d4")
  revoked: boolean; // Whether the key has been revoked
  scopes: ApiKeyScope[]; // Granular permissions specific to this key
  tenantId?: DatabaseId | null; // Multi-tenancy support
  usageCount: number; // Number of times the key has been used
  userId: DatabaseId; // User who owns the key
}

// Session Store Interface
export interface SessionStore {
  close(): Promise<void>;
  delete(sessionId: DatabaseId): Promise<void>;
  deletePattern(pattern: string): Promise<number>;
  get(sessionId: DatabaseId): Promise<User | null>;
  getSessionData?(sessionId: DatabaseId): Promise<SessionData | null>;
  set(
    sessionId: DatabaseId,
    user: User,
    expiration: ISODateString,
    metadata?: SessionMetadata,
  ): Promise<void>;
  updateSessionAmr?(
    sessionId: DatabaseId,
    amr: string[],
    mfaVerifiedAt?: ISODateString,
  ): Promise<void>;
  refreshSessionIssuedAt?(sessionId: DatabaseId, newIssuedAtMs?: number): Promise<void>;
  /**
   * Re-stamps a live session with a freshly resolved permission mask and the
   * epoch it was resolved at. Optional: a store that cannot persist it still
   * authorizes correctly for the current request, the next read just recomputes.
   */
  updateSessionPermissions?(
    sessionId: DatabaseId,
    permMask: bigint | undefined,
    permRev: number,
  ): Promise<void>;
  validateWithDB(
    sessionId: DatabaseId,
    dbValidationFn: (sessionId: DatabaseId) => Promise<User | null>,
  ): Promise<User | null>;
}

// Collection Interface
export interface Collection {
  collection_id: string; // Unique identifier for the collection
  name: string; // Name of the collection
  permissions: PermissionId[]; // Permissions specific to this collection
}

// Cookie Type
export interface Cookie {
  attributes: {
    // Attributes of the cookie
    sameSite: boolean | "lax" | "strict" | "none" | undefined;
    path: string;
    httpOnly: boolean;
    expires: ISODateString; // Expiration date of the cookie (ISO date string)
    secure: boolean;
  };
  name: string; // Name of the cookie
  value: string; // Value of the cookie
}

// RateLimit Interface
export interface RateLimit {
  action: ConfigPermissionAction; // Action being rate-limited
  current: number; // Current count of actions performed
  lastActionAt: string; // Last action timestamp (ISO date string)
  limit: number; // Maximum allowed actions
  user_id: string; // User ID the rate limit applies to
  windowMs: number; // Time window in milliseconds
}

// Model Interface for Generic CRUD Operations
export interface Model<T> {
  // Counts the number of documents matching the query
  countDocuments(query?: Partial<T>): Promise<number>;
  // Creates a new document
  create(data: Partial<T>): Promise<T>;

  // Deletes a single document matching the query
  deleteOne(query: Partial<T>): Promise<void>;

  // Finds multiple documents matching the query
  find(query: Partial<T>): Promise<T[]>;

  // Finds a single document matching the query
  findOne(query: Partial<T>): Promise<T | null>;

  // Updates a single document matching the query
  updateOne(query: Partial<T>, update: Partial<T>): Promise<void>;
}

// Additional Types
export type WidgetId = string; // Unique identifier for a widget
export type PermissionId = string;
export type ConfigPermissionAction = string;
export type Field = FieldDefinition;

// Schema Interface
export interface Schema {
  fields: Field[]; // Array of fields defined in the schema
  icon?: string; // Optional icon representing the schema
  permissions?: RolePermissions; // Role-based permissions associated with the schema
  revision?: boolean; // Indicates if the schema supports revisions
  status?: string; // Optional status of the schema
}
