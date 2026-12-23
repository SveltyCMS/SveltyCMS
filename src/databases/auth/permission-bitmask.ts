/**
 * @file src/databases/auth/permission-bitmask.ts
 * @description 256-bit permission index for SveltyCMS.
 *
 * The **string permission id is the source of truth**. A principal's grants are
 * the ids listed on its role rows; the mask below is an acceleration index
 * derived from those ids (one `(mask & bit) !== 0n` register test instead of a
 * set lookup on the hot authorization lanes). Nothing is ever granted *only*
 * because a bit is set: `can()` in `./permissions-can` re-checks the string
 * model whenever the mask cannot answer authoritatively (dynamic ids, scoped
 * grants, derived `workflow:<wf>:<transition>` ids, stale epoch).
 *
 * Bit layout of the 256-bit mask:
 * - `0..44`     static catalog bits (`PERMISSION_CATALOG[*].bitIndex`), fixed forever
 * - `45..62`    process-local dynamic bits (legacy 64-bit dynamic window)
 * - `63`        legacy field-grant PRESENCE bit — never a grant, never allocated
 * - `64..255`   widened dynamic window for registered permission ids
 *
 * Features:
 * - Maps all granular permissions (ENDPOINT_PERMISSIONS and core system permissions)
 *   to a fixed BigInt bitset table for single-instruction CPU register evaluation ((mask & req) !== 0n).
 * - Reads masks persisted by the previous 64-bit engine (`normalizePermMask`), so
 *   live sessions and stored role masks keep working across the widening.
 * - Supports atomic cross-worker in-memory role bitset invalidation via SharedArrayBuffer/Atomics and BroadcastChannel.
 * - Provides forward-compatible extension hooks for future field-based access control (FLAC).
 */

import type { Role, User } from "./types";
import { isAdmin } from "./constants";
import { PERMISSION_CATALOG, resolvePermissionId } from "./permission-catalog";

/**
 * Bitmask definitions derived from the canonical permission catalog.
 * Fixed bit assignment guarantees zero-drift across workers and restarts;
 * alias ids (`users:read`, `collections:create`, …) share their canonical bit.
 */
export const PERMISSION_BITS: Record<string, bigint> = (() => {
  const bits: Record<string, bigint> = {};
  for (const permission of PERMISSION_CATALOG) {
    if (permission.bitIndex === undefined) continue;
    const bit = 1n << BigInt(permission.bitIndex);
    bits[permission.id] = bit;
    for (const alias of permission.aliases ?? []) {
      bits[alias] = bit;
    }
  }
  return bits;
})();

/** Width of the widened permission mask, in bits. */
export const PERMISSION_MASK_BITS = 256;
/** Highest addressable bit index (inclusive). */
export const MAX_PERMISSION_BIT_INDEX = PERMISSION_MASK_BITS - 1;
/** `1n << 256n` — masks are kept strictly below this value. */
export const PERMISSION_MASK_LIMIT: bigint = 1n << BigInt(PERMISSION_MASK_BITS);

/** Width of the mask the engine persisted before the widening. */
export const LEGACY_PERM_MASK_BITS = 64;
/** `0xffff_ffff_ffff_ffffn` — the admin super-mask stored by the 64-bit engine. */
export const LEGACY_ADMIN_PERM_MASK: bigint = 0xffff_ffff_ffff_ffffn;

/** All 256 bits set — root admin super-mask */
export const ADMIN_PERM_MASK: bigint = PERMISSION_MASK_LIMIT - 1n;
export const EMPTY_PERM_MASK: bigint = 0n;

/**
 * Bit index reserved for the legacy 64-bit field-grant presence indicator.
 * Never allocated to a permission and never read as a grant.
 */
export const LEGACY_FIELD_PRESENCE_BIT_INDEX = 63;

/**
 * Bit 63 is a PRESENCE INDICATOR, never a grant: it is set when a role or user holds at
 * least one `field:*` permission so a 64-bit mask can signal "this principal has
 * field-level grants". No authorization path may read it as "all field permissions" —
 * a `field:*` id resolves to `0n` in `getPermissionBit` (so `hasPermissionBitmask`
 * stays fail-closed) and field-level access control is string-based in
 * `field-permission-service.ts`.
 *
 * In the 256-bit engine a dedicated bit is no longer needed (field grants are read
 * from the string grants), but the bit stays reserved so a mask persisted by the
 * 64-bit engine can never be misread as a grant of whatever id would own bit 63.
 */
export const FIELD_PERMISSION_OVERFLOW_BIT: bigint = 1n << BigInt(LEGACY_FIELD_PRESENCE_BIT_INDEX);

/**
 * Derived workflow permission grammar: `workflow:<workflowId>:<transitionId>`.
 *
 * These ids are granted as strings and are NEVER allocated a mask bit (the id space
 * is unbounded — one pair per workflow transition), so the mask cannot be the only
 * thing consulted for them.
 */
const DERIVED_WORKFLOW_PERMISSION = /^workflow:[^:]+:[^:]+$/;

/** True for a derived `workflow:<workflowId>:<transitionId>` permission id. */
export function isDerivedWorkflowPermissionId(permissionId: string): boolean {
  return DERIVED_WORKFLOW_PERMISSION.test(permissionId);
}

/**
 * Returns the bit for a bit index, refusing indices outside the 256-bit window.
 * Any index in `0..255` is representable — there is no sentinel bit in the
 * widened layout.
 */
export function permissionBit(bitIndex: number): bigint {
  if (!Number.isInteger(bitIndex) || bitIndex < 0 || bitIndex > MAX_PERMISSION_BIT_INDEX) {
    return 0n;
  }
  return 1n << BigInt(bitIndex);
}

/**
 * Normalizes a mask read from storage/session into the 256-bit layout.
 *
 * - the 64-bit admin super-mask (`0xffff…ffff`) becomes `ADMIN_PERM_MASK`, so an
 *   admin session minted before the widening keeps every grant;
 * - bits above 255 are dropped (a corrupt/hostile value can never widen the mask);
 * - everything else is passed through unchanged: bits `0..62` mean the same thing
 *   they meant in the 64-bit engine, and bit 63 keeps its presence-only meaning.
 */
export function normalizePermMask(mask: bigint): bigint {
  if (mask === LEGACY_ADMIN_PERM_MASK) return ADMIN_PERM_MASK;
  if (mask === ADMIN_PERM_MASK) return ADMIN_PERM_MASK;
  if (mask < 0n) return 0n;
  return mask & ADMIN_PERM_MASK;
}

/** True when the value carries no bit above the legacy 64-bit window. */
export function isLegacyPermMask(mask: bigint): boolean {
  return mask >= 0n && mask <= LEGACY_ADMIN_PERM_MASK;
}

/** Bitmask of all statically assigned catalog bits (0..(highestStaticBit - 1)). */
const _highestStaticBit = (() => {
  let next = 0n;
  for (const permission of PERMISSION_CATALOG) {
    if (permission.bitIndex !== undefined && BigInt(permission.bitIndex) >= next) {
      next = BigInt(permission.bitIndex) + 1n;
    }
  }
  return next;
})();

export const STATIC_PERM_BITS_MASK: bigint = (1n << _highestStaticBit) - 1n;

// Dynamic permission bit registry (for dynamically registered permissions).
// Allocates upward from the highest statically assigned catalog bit (45 today),
// skipping the legacy field-presence bit (63), so a dynamic id can never collide
// with `ai:admin`, with a mask persisted by the 64-bit engine, or with any
// future static bit. The window now runs to bit 255.
const _dynamicPermBits = new Map<string, bigint>();
let _nextDynamicBit = _highestStaticBit;

/**
 * True when the id may hold a mask bit. Field grants and derived
 * `workflow:<wf>:<transition>` ids are string-only: an unbounded id space cannot
 * be indexed by a fixed-width mask.
 */
function isBitAllocatable(permissionId: string): boolean {
  return !permissionId.startsWith("field:") && !isDerivedWorkflowPermissionId(permissionId);
}

/**
 * Returns the fixed catalog mask for a permission ID, or `0n` if the
 * permission is dynamic/unmapped. Safe for cross-node session masks.
 */
export function getStaticPermissionBit(permissionId: string): bigint {
  return PERMISSION_BITS[permissionId] ?? PERMISSION_BITS[resolvePermissionId(permissionId)] ?? 0n;
}

/**
 * Strip process-local dynamic permission bits (45..62 and 64..255) before
 * persisting a session `permMask` into shared storage (Redis/cluster),
 * preventing bit collisions across workers or restarts. Static bits (0..44) and
 * `ADMIN_PERM_MASK` are preserved verbatim; a legacy 64-bit admin mask is first
 * normalized so it keeps its meaning.
 */
export function toPersistablePermMask(mask: bigint): bigint {
  const normalized = normalizePermMask(mask);
  if (normalized === ADMIN_PERM_MASK) return ADMIN_PERM_MASK;
  return normalized & STATIC_PERM_BITS_MASK;
}

/**
 * Returns the BigInt mask for a permission ID.
 * Returns 0n if the permission is unmapped or string-only (field grants and
 * derived workflow ids are never bit-indexed).
 */
export function getPermissionBit(permissionId: string): bigint {
  const staticBit = getStaticPermissionBit(permissionId);
  if (staticBit !== 0n) return staticBit;

  // Dynamic catalog ids have no fixed bitIndex, so aliases must resolve to the
  // canonical id before the process-local allocator sees them. Keying the map
  // by the raw alias would hand the same permission two different bits and make
  // `hasPermissionWithRoles(aliasGrant, canonicalRequest)` fail closed.
  const canonicalId = resolvePermissionId(permissionId);
  const dynamicBit = _dynamicPermBits.get(canonicalId);
  if (dynamicBit !== undefined) return dynamicBit;

  // Dynamically allocate inside the 256-bit window.
  if (isBitAllocatable(canonicalId)) {
    while (_nextDynamicBit <= BigInt(MAX_PERMISSION_BIT_INDEX)) {
      const index = Number(_nextDynamicBit);
      _nextDynamicBit += 1n;
      if (index === LEGACY_FIELD_PRESENCE_BIT_INDEX) continue; // reserved legacy presence bit
      const bit = permissionBit(index);
      // A bit already present in the static table would be a collision — skip it.
      if ((STATIC_PERM_BITS_MASK & bit) !== 0n) continue;
      _dynamicPermBits.set(canonicalId, bit);
      return bit;
    }
  }

  return 0n;
}

/**
 * Registers a dynamic permission into the bitmask table.
 */
export function registerBitmaskPermission(permissionId: string): bigint {
  return getPermissionBit(permissionId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Atomic in-memory role bitset invalidation across worker threads
// ─────────────────────────────────────────────────────────────────────────────

// Shared buffer with atomic version counter for sub-microsecond cross-thread invalidation
const _sharedBuffer =
  typeof SharedArrayBuffer !== "undefined" ? new SharedArrayBuffer(4) : new ArrayBuffer(4);
const _roleVersionArray = new Int32Array(_sharedBuffer);

/**
 * Wall-clock permission epoch — the value a session carries in `permRev`.
 *
 * The Atomics counter above is per process (a fresh worker starts at 0 again, a
 * restart resets it), so it can only version an in-memory cache. A session that
 * outlives a worker needs a value that is comparable ACROSS processes and
 * restarts, hence a millisecond stamp: monotonically increasing per process
 * (`max(now, last + 1)`) and, once published to the shared cache by
 * `permission-epoch.server.ts`, identical for every worker that reads it.
 *
 * Not persisted into any DB column — it lives in the session store metadata and
 * in the turbo context only.
 */
let _localPermissionEpoch = 0;
/** Highest epoch published by another worker (shared cache) or adopted at boot. */
let _peerPermissionEpoch = 0;

// WeakMap cache: Role -> { version: number; mask: bigint }
const _roleBitmaskCache = new WeakMap<object, { version: number; mask: bigint }>();

let _roleBroadcastChannel: BroadcastChannel | null = null;
if (typeof globalThis.BroadcastChannel !== "undefined") {
  try {
    _roleBroadcastChannel = new globalThis.BroadcastChannel("sveltycms:roles");
    _roleBroadcastChannel.onmessage = (event) => {
      if (event.data?.type === "INVALIDATE_ROLE_BITSETS") {
        Atomics.add(_roleVersionArray, 0, 1);
      }
    };
  } catch {
    // Non-fatal if BroadcastChannel isn't supported in worker environment
  }
}

/**
 * Atomically invalidates cached role bitsets across all worker threads and
 * advances the wall-clock permission epoch.
 *
 * Returns the epoch every session must now carry; a session stamped with an
 * older value re-resolves its mask on the next request (see
 * `resolveSessionPermissions`). Same-process invalidation is immediate; other
 * workers learn the value through `publishPermissionEpoch()`.
 */
export function invalidateRoleBitsetsGlobally(): number {
  Atomics.add(_roleVersionArray, 0, 1);
  if (_roleBroadcastChannel) {
    try {
      _roleBroadcastChannel.postMessage({ type: "INVALIDATE_ROLE_BITSETS" });
    } catch {
      // Non-fatal
    }
  }
  _localPermissionEpoch = Math.max(Date.now(), _peerPermissionEpoch + 1, _localPermissionEpoch + 1);
  return _localPermissionEpoch;
}

/**
 * Adopts an epoch published by another worker (or read back from the shared
 * cache) without invalidating anything locally.
 */
export function primePermissionEpoch(epoch: number): void {
  const parsed = Number.isFinite(epoch) ? Math.trunc(epoch) : 0;
  if (parsed > _peerPermissionEpoch) _peerPermissionEpoch = parsed;
}

const DEFAULT_ROLE_NAMES: Record<string, string> = {
  admin: "Administrator",
  developer: "Developer",
  editor: "Editor",
  author: "Author",
};

/**
 * Compiles a role's permissions into a single BigInt mask.
 * Cached in WeakMap and invalidated atomically when roles are modified.
 */
export function getRolePermMask(role: Role): bigint {
  if (role.isAdmin) return ADMIN_PERM_MASK;

  const currentVersion = Atomics.load(_roleVersionArray, 0);
  const cached = _roleBitmaskCache.get(role);
  if (cached && cached.version === currentVersion) {
    return cached.mask;
  }

  let mask = 0n;
  for (const permId of role.permissions || []) {
    const bit = getPermissionBit(permId);
    if (bit !== 0n) {
      mask |= bit;
    } else if (permId.startsWith("field:")) {
      mask |= FIELD_PERMISSION_OVERFLOW_BIT;
    }
  }

  _roleBitmaskCache.set(role, { version: currentVersion, mask });
  return mask;
}

/**
 * Computes the total combined 64-bit permission mask for a user across all assigned roles.
 */
export function computeUserPermMask(user: User, roles: Role[] = []): bigint {
  if (isAdmin(user)) return ADMIN_PERM_MASK;

  let userMask = 0n;

  // Direct user-level permissions override
  if (Array.isArray(user.permissions)) {
    for (const p of user.permissions) {
      const bit = getPermissionBit(p);
      if (bit !== 0n) userMask |= bit;
      else if (p.startsWith("field:")) userMask |= FIELD_PERMISSION_OVERFLOW_BIT;
    }
  }

  const userRoleLower = (user.role || "").toLowerCase();
  const defaultRoleName = DEFAULT_ROLE_NAMES[userRoleLower];

  for (let i = 0; i < roles.length; i++) {
    const role = roles[i];
    const matches =
      role._id === user.role || (defaultRoleName ? role.name === defaultRoleName : false);
    if (!matches) continue;
    if (role.isAdmin) return ADMIN_PERM_MASK;

    userMask |= getRolePermMask(role);
  }

  return userMask;
}

/**
 * High-performance bitwise evaluation: single CPU register operation ((mask & req) !== 0n).
 * Accepts either a pre-computed BigInt bit or a permission string ID.
 *
 * A mask persisted by the 64-bit engine is normalized first, so a stored admin
 * mask (`0xffff…ffff`) still grants and no bit above 255 is ever consulted.
 * Returns false for ids that are not bit-indexed (field grants, derived workflow
 * ids): those must be decided on the string grants by `can()`.
 */
export function hasPermissionBitmask(userMask: bigint, reqBit: bigint | string): boolean {
  const mask = normalizePermMask(userMask);
  if (mask === ADMIN_PERM_MASK) return true;
  const bit = typeof reqBit === "string" ? getPermissionBit(reqBit) : reqBit;
  if (bit === 0n || bit > ADMIN_PERM_MASK) return false;
  return (mask & bit) !== 0n;
}

// ─────────────────────────────────────────────────────────────────────────────
// Dynamic Multi-Word Uint32Array Bitset Engine
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the current permission epoch — the value a session stores as
 * `permRev` and the turbo context is stamped with.
 *
 * `max(local change, epoch published by a peer)`, so a worker that changed a
 * role and a worker that merely read the shared cache agree on the same number.
 * Sync by design: the hot lanes compare against it without an await, and the
 * distributed read happens once per memo window in `permission-epoch.server.ts`.
 */
export function getRoleBitsetVersion(): number {
  return _localPermissionEpoch > _peerPermissionEpoch
    ? _localPermissionEpoch
    : _peerPermissionEpoch;
}

/**
 * Checks if a session's cached permission revision is stale compared to the
 * current permission epoch.
 *
 * `undefined` means the session predates epoch stamping: it is reported as NOT
 * stale here so the fast lanes keep working, and the session path
 * (`resolveSessionPermissions`) refreshes such a session on its next read.
 */
export function isPermissionBitsetStale(sessionPermRev?: number): boolean {
  if (sessionPermRev === undefined) return false;
  return sessionPermRev !== getRoleBitsetVersion();
}

/**
 * Creates an empty multidimensional permission bitset.
 */
export function createPermissionBitset(initialWords = 4): Uint32Array {
  return new Uint32Array(Math.max(1, initialWords));
}

/**
 * Sets a specific bit index in the multidimensional bitset.
 * Automatically grows the Uint32Array if bitIndex exceeds current capacity.
 */
export function setPermissionBitIndex(bitset: Uint32Array, bitIndex: number): Uint32Array {
  const word = bitIndex >>> 5; // Math.floor(bitIndex / 32)
  const bit = bitIndex & 31; // bitIndex % 32

  let target = bitset;
  if (word >= target.length) {
    const expanded = new Uint32Array(word + 1);
    expanded.set(target);
    target = expanded;
  }

  target[word] |= 1 << bit;
  return target;
}

/**
 * Checks whether a specific bit index is granted in a multidimensional bitset or serialized words.
 */
export function hasPermissionBitIndex(
  bitset: Uint32Array | number[] | undefined | null,
  bitIndex: number,
): boolean {
  if (!bitset) return false;
  const word = bitIndex >>> 5;
  if (word >= bitset.length) return false;
  const bit = bitIndex & 31;
  const val = bitset[word];
  if (val === undefined) return false;
  return (val & (1 << bit)) !== 0;
}

/**
 * Serializes a Uint32Array bitset to a JSON-safe number array.
 */
export function serializePermissionBitset(bitset: Uint32Array): number[] {
  return Array.from(bitset);
}

/**
 * Rehydrates a Uint32Array bitset from serialized number array words.
 */
export function rehydratePermissionBitset(permBits?: Uint32Array | number[] | null): Uint32Array {
  if (permBits instanceof Uint32Array) return permBits;
  return permBits && permBits.length > 0 ? Uint32Array.from(permBits) : new Uint32Array(4);
}
