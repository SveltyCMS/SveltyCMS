/**
 * @file src/databases/auth/can.ts
 * @description The single authorization decision function for SveltyCMS.
 *
 * `can(actor, permissionId, subject?)` answers one question — may this principal
 * perform this permission on this subject — and every new authorization site is
 * expected to call it. It is a pure, synchronous predicate so the hot lanes
 * (hooks, dispatcher) can use it without an await.
 *
 * Decision order (first match wins):
 * 1. Tenant isolation — a subject in another tenant is never reachable.
 * 2. Admin — `user.isAdmin` / `actor.isAdmin` (all 256 bits).
 * 3. Revocation — a session issued at or before a user/tenant/global revocation
 *    epoch is denied (see `revocation-epoch.ts`), regardless of grants.
 * 4. Mask fast path — when the session carries an epoch-fresh mask and the id is
 *    bit-indexed, one `(mask & bit) !== 0n` test decides (see `permission-bitmask.ts`).
 * 5. String grants — the source of truth: the ids on the user's own record and on
 *    its role rows, including scoped (`!own`, `!section:<id>`) and derived
 *    (`workflow:<workflowId>:<transitionId>`) grants.
 *
 * Scope semantics:
 * - `any`          the grant applies to every row of the resource (default)
 * - `own`          the grant applies only to rows the actor owns (`subject.ownerId`)
 * - `section:<id>` the grant applies only inside that section/collection
 *
 * A grant is unscoped by default and then satisfies every scope; a scoped grant
 * (`content:write!own`) only ever satisfies its own scope, so widening a request
 * from `own` to `any` cannot be used to escape the scope. The scope of a grant is
 * encoded in the permission id with `!`, a character no catalog id uses.
 */

import { isAdmin } from "./constants";
import { resolvePermissionId } from "./permission-catalog";
import {
  getPermissionBit,
  hasPermissionBitmask,
  isDerivedWorkflowPermissionId,
  isPermissionBitsetStale,
  normalizePermMask,
} from "./permission-bitmask";
import { isSessionRevoked } from "./revocation-epoch";
import type { Role, User } from "./types";

/** Where a permission applies: everything, only the actor's rows, or one section. */
export type PermissionScope = "any" | "own" | `section:${string}`;

export interface CanSubject {
  /** Requested scope. Defaults to `any`. */
  scope?: PermissionScope;
  /** Row owner id — required to satisfy an `own` scope. */
  ownerId?: string | null;
  /** Section/collection id — required to satisfy a `section:<id>` scope. */
  sectionId?: string | null;
  /** Tenant the subject belongs to. A mismatch denies before any grant is read. */
  tenantId?: string | null;
}

export interface CanActor {
  user?: User | null;
  /** Role rows, already loaded for this request. */
  roles?: Role[];
  /** Session mask (64-bit legacy or 256-bit). `string` is accepted as persisted. */
  permMask?: bigint | string | null;
  /** Epoch the mask was resolved at (`session.permRev`). */
  permRev?: number;
  /** Session issue time (ms). Enables the revocation-epoch check. */
  sessionIssuedAt?: number;
  /** Explicit admin flag from the request context (turbo/auth). */
  isAdmin?: boolean;
  tenantId?: string | null;
  /**
   * Explicit grant list (API keys, tests, impersonation). When provided it
   * replaces the grants derived from `user` + `roles`.
   */
  grants?: readonly string[];
}

interface Grant {
  /** Canonical (alias-resolved) permission id. */
  id: string;
  scope: PermissionScope;
}

const DEFAULT_ROLE_NAMES: Record<string, string> = {
  admin: "Administrator",
  developer: "Developer",
  editor: "Editor",
  author: "Author",
};

const OWN_SUFFIX = "!own";
const SECTION_PREFIX = "!section:";

function actorIdOf(actor: CanActor): string | null {
  const id = actor.user?._id;
  if (id === undefined || id === null || id === "") return null;
  return String(id);
}

function tenantIdOf(actor: CanActor): string | null {
  const tenant = actor.tenantId ?? actor.user?.tenantId;
  if (tenant === undefined || tenant === null || tenant === "") return null;
  return String(tenant);
}

function coerceMask(mask: CanActor["permMask"]): bigint | undefined {
  if (mask === undefined || mask === null) return undefined;
  if (typeof mask === "bigint") return normalizePermMask(mask);
  const trimmed = mask.trim();
  if (trimmed === "") return undefined;
  try {
    return normalizePermMask(BigInt(trimmed));
  } catch {
    return undefined;
  }
}

/**
 * Parses one grant id into its canonical id + scope.
 * `content:write` → any, `content:write!own` → own,
 * `content:write!section:blog` → that section.
 */
function parseGrant(raw: string): Grant | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let id = raw;
  let scope: PermissionScope = "any";

  if (id.endsWith(OWN_SUFFIX)) {
    id = id.slice(0, -OWN_SUFFIX.length);
    scope = "own";
  } else {
    const sectionAt = id.indexOf(SECTION_PREFIX);
    if (sectionAt > 0) {
      const sectionId = id.slice(sectionAt + SECTION_PREFIX.length);
      id = id.slice(0, sectionAt);
      scope = `section:${sectionId}`;
    }
  }

  if (id.length === 0) return null;
  return { id: resolvePermissionId(id), scope };
}

/** True when a role row belongs to this user (same matching as the mask builder). */
function roleMatchesUser(role: Role, user: User): boolean {
  if (role._id !== undefined && String(role._id) === String(user.role)) return true;
  const userRoleLower = (user.role || "").toLowerCase();
  if (!userRoleLower) return false;
  const defaultName = DEFAULT_ROLE_NAMES[userRoleLower];
  if (defaultName && role.name === defaultName) return true;
  return typeof role.name === "string" && role.name.toLowerCase() === userRoleLower;
}

/**
 * The user's effective grants as canonical ids — the source of truth.
 *
 * Built from `user.permissions` and every role row that matches the user's role;
 * a matching admin role short-circuits to `null` (meaning "everything"). Returns
 * an empty list for an unmapped principal (fail-closed).
 */
export function resolveGrants(actor: CanActor | null | undefined): Grant[] | null {
  if (!actor) return [];
  if (actor.grants !== undefined) {
    const parsed: Grant[] = [];
    for (const raw of actor.grants) {
      const grant = parseGrant(raw);
      if (grant) parsed.push(grant);
    }
    return parsed;
  }

  const user = actor.user;
  if (!user) return [];

  const out: Grant[] = [];
  const push = (raw: string | undefined | null): void => {
    if (!raw) return;
    const grant = parseGrant(raw);
    if (grant) out.push(grant);
  };

  if (Array.isArray(user.permissions)) {
    for (const raw of user.permissions) push(String(raw));
  }

  for (const role of actor.roles ?? []) {
    if (!role || !roleMatchesUser(role, user)) continue;
    if (role.isAdmin) return null; // holds every permission
    for (const raw of role.permissions ?? []) push(String(raw));
  }

  return out;
}

/** Candidate grant ids for a requested id, most specific first. */
function candidateIds(canonicalId: string): string[] {
  const candidates = [canonicalId];
  if (isDerivedWorkflowPermissionId(canonicalId)) {
    const [, workflowId] = canonicalId.split(":");
    // Per-workflow wildcard only. The generic base capability
    // (`workflow:transition`) is NOT a candidate here: it is the right to run a
    // step, not every step of every workflow, so it must not answer
    // `workflow:<wf>:<transition>`. Per-workflow narrowing is what `requiredRole`
    // is for; a caller that wants the whole workflow grants the wildcard.
    candidates.push(`workflow:${workflowId}:*`);
  }
  return candidates;
}

/**
 * Does a single grant satisfy this request?
 *
 * Only a grant at least as broad as the requested scope can: an unscoped grant
 * satisfies any scope, a scoped grant satisfies only its own scope.
 */
function grantSatisfies(
  grant: Grant,
  candidates: string[],
  scope: PermissionScope,
  actorId: string | null,
  subject: CanSubject,
): boolean {
  if (!candidates.includes(grant.id)) return false;
  // An unscoped grant is the tenant-wide grant and satisfies every scope.
  if (grant.scope === "any") return true;
  // A scoped grant can never answer the tenant-wide question.
  if (scope === "any") return false;

  if (grant.scope === "own") {
    // `own` scope: the row must be owned by the actor. No owner id → deny.
    if (scope !== "own" || actorId === null || subject.ownerId === null) return false;
    if (subject.ownerId === undefined) return false;
    return String(subject.ownerId) === actorId;
  }

  // A section grant is a row-set grant, never an ownership grant: it says
  // "rows in this section", not "rows this actor owns". Answering an `own`
  // request with it would let a section editor touch everyone's rows in the
  // section, so the ownership question stays unanswered.
  if (scope === "own") return false;

  // Section-scoped grant: `section:*` covers every section, else the id must match.
  const grantedSection = grant.scope.slice("section:".length);
  const requestedSection = scope.startsWith("section:")
    ? scope.slice("section:".length)
    : subject.sectionId;
  if (!requestedSection) return false;
  return grantedSection === "*" || grantedSection === String(requestedSection);
}

/** True when a scope is at least as broad as another: `any` ⊇ everything. */
function scopeCovers(grantScope: PermissionScope, requested: PermissionScope): boolean {
  if (grantScope === "any") return true;
  if (grantScope === "own") return requested === "own";
  if (!requested.startsWith("section:")) return false;
  const granted = grantScope.slice("section:".length);
  return granted === "*" || granted === requested.slice("section:".length);
}

/**
 * Does the actor hold a grant for this permission at this scope, ignoring the
 * subject? Used by handlers to decide whether an ownership lookup is worth doing
 * before asking `can()` with `scope: "own"`.
 */
export function holdsScopedGrant(
  actor: CanActor | null | undefined,
  permissionId: string,
  scope: PermissionScope = "own",
): boolean {
  if (!actor || !permissionId) return false;
  const grants = resolveGrants(actor);
  if (grants === null) return true; // admin role
  const candidates = candidateIds(resolvePermissionId(permissionId));
  return grants.some((grant) => candidates.includes(grant.id) && scopeCovers(grant.scope, scope));
}

/**
 * THE decision function.
 *
 * `can(actor, "collection:write", { scope: "own", ownerId: row.createdBy })`
 * answers "may this actor write *this* row". Omitting the subject asks the
 * tenant-wide question (`scope: "any"`).
 */
export function can(
  actor: CanActor | null | undefined,
  permissionId: string,
  subject?: CanSubject,
): boolean {
  if (!actor || typeof permissionId !== "string" || permissionId.length === 0) return false;

  const scope: PermissionScope = subject?.scope ?? "any";

  // 1. Tenant isolation: never cross a tenant boundary, not even for an admin.
  const actorTenant = tenantIdOf(actor);
  if (subject?.tenantId && actorTenant && String(subject.tenantId) !== actorTenant) {
    return false;
  }

  // 2. Admin — every permission, every row, every section.
  if (actor.isAdmin === true || isAdmin(actor.user as Parameters<typeof isAdmin>[0])) {
    return true;
  }

  const actorId = actorIdOf(actor);

  // 3. Revocation epochs: a revoked session holds nothing (0 DB reads).
  if (actor.sessionIssuedAt !== undefined) {
    if (isSessionRevoked(actor.sessionIssuedAt, actorId ?? undefined, actorTenant)) {
      return false;
    }
  }

  const canonicalId = resolvePermissionId(permissionId);
  const mask = coerceMask(actor.permMask);

  // 4. Mask fast path — only for the unscoped question, only for bit-indexed ids,
  // and only while the mask is known to be epoch-fresh (a stale mask is an index
  // of grants that may no longer exist).
  if (scope === "any" && mask !== undefined && mask !== 0n) {
    const maskFresh = !isPermissionBitsetStale(actor.permRev);
    const bit = getPermissionBit(canonicalId);
    if (maskFresh && bit !== 0n) {
      // Legacy 64-bit masks index exactly the same bits for these ids, so this is
      // the same answer the string path would give.
      return hasPermissionBitmask(mask, bit);
    }
  }

  // 5. String grants — the source of truth.
  const grants = resolveGrants(actor);
  if (grants === null) return true; // matching admin role
  if (grants.length === 0) return false;

  const candidates = candidateIds(canonicalId);
  return grants.some((grant) => grantSatisfies(grant, candidates, scope, actorId, subject ?? {}));
}

/** Request-locals shape `can()` can be fed without a wrapper. */
export interface CanLocals {
  user?: User | null;
  roles?: Role[];
  permMask?: bigint | string | null;
  permRev?: number;
  isAdmin?: boolean;
  tenantId?: string | null;
  sessionIssuedAt?: number;
}

/** Builds a `CanActor` from request locals (SvelteKit `event.locals`). */
export function actorFromLocals(locals: CanLocals | null | undefined): CanActor {
  if (!locals) return {};
  return {
    user: locals.user ?? null,
    roles: locals.roles ?? [],
    permMask: locals.permMask,
    permRev: locals.permRev,
    isAdmin: locals.isAdmin,
    tenantId: locals.tenantId,
    sessionIssuedAt: locals.sessionIssuedAt,
  };
}
