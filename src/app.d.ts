/**
 * @file src/app.d.ts
 * @description This file defines the types for the app.
 */

import type { Role, Token, User } from "@src/databases/auth/types";
import type { DatabaseAdapter, Theme, DatabaseId } from "@src/databases/db-interface";

declare global {
  namespace App {
    interface Error {
      message: string;
      code?: string;
    }
    interface Locals {
      // Setup hook caching
      __setupConfigExists?: boolean;
      __setupState?: import("@utils/server/setup-check").SetupState;
      __setupLogged?: boolean;
      __setupLoginRedirectLogged?: boolean;
      __setupRedirectLogged?: boolean;
      // Per-request handoff: the API dispatcher already wrote the L1 turbo entry
      // (with tags) for a stashed-body GET, so handle-api-requests skips its
      // duplicate write unless a super-admin `?tenantId=` override re-scoped it.
      __dispatcherTurboWrite?: boolean;
      /** Verified test-secret request; skips normal auth/rate-limit gates. */
      __testBypass?: boolean;
      /**
       * `handle-api-requests` already evaluated the shared endpoint gate for
       * this request; the dispatcher must not evaluate it a second time.
       */
      __endpointAuthorized?: boolean;
      /**
       * Memoised per-request API route facts (parsed segments, public-route
       * verdict, plugin match) shared by `handle-api-requests` and the
       * dispatcher so path parsing and route classification run once.
       */
      __apiRoute?: import("@src/databases/auth/endpoint-authorization").ApiRouteContext;
      /** Warm turbo-auth context was already validated for this request. */
      __turboAuth?: boolean;
      __flags?: import("@src/utils/hook-utils").RequestFlags;
      allTokens: Token[];
      allUsers: User[];
      collections?: unknown;

      // API pipeline hand-off fields (parsed bodies, wire payloads, GraphQL AST).
      __parsedJsonBody?: Record<string, unknown> | null;
      __graphqlParsedBody?: Record<string, unknown>;
      __graphqlBodyText?: string;
      __graphqlAst?: import("graphql").DocumentNode;
      apiData?: unknown;
      __apiData?: unknown;
      apiBody?: string;
      apiDataHash?: string;
      dbInitializationError?: string;
      /** Resolved system actor (scheduler / internal token). */
      isSystem?: boolean;

      // High-performance Local API (Payload style)
      cms?: import("@src/services/sdk").LocalsFacade;

      cspNonce?: string;
      customCss: string;
      darkMode: boolean;
      /** Request-scoped SSR language (set by handleUserPreferences). */
      systemLanguage?: string;
      /** Request-scoped SSR content language (set by handleUserPreferences). */
      contentLanguage?: string;
      /** Tenant-scoped adapter when MULTI_TENANT + tenantId (use for request DB work). */
      dbAdapter?: DatabaseAdapter | null;
      /** Raw adapter without tenant injection (scheduler, migrations, cross-tenant admin). */
      dbAdapterUnscoped?: DatabaseAdapter | null;
      degradedServices?: string[];
      getSession: () => Promise<import("@auth/core/types").Session | null>;
      hasManageUsersPermission: boolean;
      hasAdminPermission: boolean;
      isAdmin: boolean;
      isFirstUser: boolean;
      language: string;
      permissions: string[];
      roles: Role[];
      /** Narrowed subset of `roles` actually held by the current `user` (memoized once in `handleAuthorization`). */
      callerRoles?: Role[];
      session_id?: DatabaseId;
      /**
       * Session id parsed once by `classifyRequest` on API GET/HEAD/OPTIONS.
       * `null` means the cookie was scanned and was not present. Unset means
       * the classifier did not run.
       */
      turboSessionId?: string | null;
      /** Authentication Method References for the current session (e.g. ["pwd","mfa"]). */
      sessionAmr?: string[];
      /** ISO timestamp when MFA was verified for this session. */
      mfaVerifiedAt?: string;
      /** `step-up` when this request's browser does not match the session's browser. */
      sessionRisk?: "allow" | "log" | "step-up";
      /** Browser surface the session was bound to. */
      sessionBoundIp?: string;
      sessionBoundUserAgent?: string;
      /** 64-bit BigInt permission bitmask for the current session/user. */
      permMask?: bigint;
      /**
       * Permission epoch the mask above was resolved at (`session.permRev`).
       * `can()` compares it against the live epoch: without it a mask is
       * indistinguishable from an epoch-fresh one and a revoked grant would keep
       * answering from the stale bits.
       */
      permRev?: number;
      tenantId?: DatabaseId | null;
      theme: Theme | null;
      user: User | null;
      // Set by handle-authentication when a session cookie was present but invalid/expired:
      // the browser has signed in before, so the login page can default to the Sign In form.
      returningUser?: boolean;

      // Tracing and Metrics
      requestStart: number;
      requestId: string;
      /** Classified by routeResourceStateMachine in hooks.server.ts. */
      routeSpec?: import("@src/services/core/route-resource-state-machine").RouteResourceSpec;
      /** Request lane selected by the pipeline. */
      lane?: string;
      /** HTTP method uppercased once in `hooks.server.ts`; reuse instead of re-normalizing. */
      __method?: string;
    }
  }

  // Common interfaces
  interface Result {
    data: unknown;
    errors: string[];
    message: string;
    success: boolean;
  }

  // Bun runtime global (used in typeof Bun !== "undefined" guards)
  var Bun: {
    version: string;
    gc(expose?: boolean): void;
    [key: string]: any;
  };
}

declare module "bun:sqlite" {
  export class Database {
    constructor(path: string, options?: { create?: boolean; readonly?: boolean });
    query(sql: string): any;
    run(sql: string, ...params: any[]): any;
    close(): void;
  }
}
