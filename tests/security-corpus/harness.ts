/**
 * @file tests/security-corpus/harness.ts
 * @description Executable red-team corpus targets.
 *
 * `cases.json` describes the attack payloads (data only — a case that is not
 * wired to a guard proves nothing). This module maps each `target` id to a real,
 * pure guard and defines the verdict convention used by
 * `tests/unit/security/red-team-corpus.test.ts`:
 *
 *   `true`  → the guard REJECTED the payload (unsafe input recognised)
 *   `false` → the guard ACCEPTED it (safe by that guard's contract)
 *
 * Every import here must resolve under the plain `vitest.config.ts` Node
 * environment: no `$app/*` runtime state, no `window`, no network.
 *
 * ### Features:
 * - URL / path guard (`isValidDashboardEndpoint`)
 * - XSS triage (`containsXssVector`)
 * - SVG markup scrubber (`sanitizeSvg`, vector-presence before vs. after)
 * - Prototype-key filter (`sanitizeObject`, compared as before/after)
 * - MFA session AMR guard (`roleMfaRejectsSessionAmr`)
 * - Login second-factor decision (`requiresSecondFactorForLogin`)
 */

import { isValidDashboardEndpoint } from "@src/routes/(app)/dashboard/widget-sandbox";
import {
  requiresSecondFactorForLogin,
  roleMfaRejectsSessionAmr,
} from "@src/databases/auth/two-factor-auth";
import type { Role, User } from "@src/databases/auth/types";
import { sanitizeSvg } from "@src/utils/media/media-service.server";
import { containsXssVector, sanitizeObject } from "@utils/security/input-sanitizer";

/**
 * `sanitizeObject` drops `__proto__`/`constructor`/`prototype` keys when it
 * rebuilds an object. A rebuild that changes the serialized payload means the
 * guard rejected at least one key, at any depth.
 */
function prototypeKeysRejected(payload: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    // A prototype-key case must be a JSON document; an unparsable payload can
    // never reach the object walk, so treat it as rejected (unsafe/untestable).
    return true;
  }
  if (!parsed || typeof parsed !== "object") return true;
  return JSON.stringify(sanitizeObject(parsed)) !== JSON.stringify(parsed);
}

/**
 * `sanitizeSvg` is a scrubber, not a predicate. Any rewrite used to mean a
 * vector was found, but the parser-based allowlist also normalizes inert
 * markup (`<rect/>` → `<rect></rect>`), so compare semantics: reject only when
 * the payload carried an SVG vector and the sanitized output no longer does.
 */
const SVG_VECTOR_RE =
  /<(?:script|foreignobject|iframe|object|embed|style|animate|set)\b|(?:^|[\s"'/>])on[a-z]+\s*=|\bjavascript\s*:|\bdata\s*:/i;

function svgMarkupRejected(payload: string): boolean {
  if (!SVG_VECTOR_RE.test(payload)) return false;
  return !SVG_VECTOR_RE.test(sanitizeSvg(payload));
}

/** Shared role fixture for the MFA-policy corpus targets. */
function strictRole(mfaRequired: boolean): Role {
  return {
    _id: "role_strict" as Role["_id"],
    name: "Strict",
    permissions: [],
    mfaRequired,
  };
}

/**
 * Role-mandated session AMR payload: `{ mfaRequired: boolean, amr: string[] | null }`.
 * A missing `amr` normalises to `null`; malformed payloads are rejected fail-closed.
 */
function roleMfaSessionRejected(payload: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    // A malformed payload cannot describe a valid session; fail closed.
    return true;
  }
  if (!parsed || typeof parsed !== "object") return true;
  const record = parsed as Record<string, unknown>;
  const mfaRequired = record.mfaRequired;
  if (typeof mfaRequired !== "boolean") return true;
  let amr: string[] | null = null;
  const rawAmr = record.amr;
  if (rawAmr !== null && rawAmr !== undefined) {
    if (!Array.isArray(rawAmr) || !rawAmr.every((item) => typeof item === "string")) {
      return true;
    }
    amr = rawAmr as string[];
  }
  const user: Partial<User> = { role: "role_strict" };
  return roleMfaRejectsSessionAmr(user, [strictRole(mfaRequired)], amr);
}

/**
 * Login second-factor payload: `{ is2FAEnabled: boolean, roleMfaRequired: boolean }`.
 * A malformed payload is treated as "second factor required" (fail closed).
 */
function loginSecondFactorRequired(payload: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return true;
  }
  if (!parsed || typeof parsed !== "object") return true;
  const record = parsed as Record<string, unknown>;
  const is2FAEnabled = record.is2FAEnabled;
  const roleMfaRequired = record.roleMfaRequired;
  if (typeof is2FAEnabled !== "boolean" || typeof roleMfaRequired !== "boolean") {
    return true;
  }
  const user: Partial<User> = {
    role: "role_strict",
    is2FAEnabled,
  };
  return requiresSecondFactorForLogin(user, [strictRole(roleMfaRequired)]);
}

/**
 * Guard registry. Keys are referenced by `target` in `cases.json`; a case whose
 * target is missing here fails the corpus test (no silently skipped payloads).
 */
export const TARGETS: Record<string, (payload: string) => boolean> = {
  "dashboard-endpoint": (payload) => !isValidDashboardEndpoint(payload),
  "xss-vector": (payload) => containsXssVector(payload),
  "svg-markup": svgMarkupRejected,
  "prototype-keys": prototypeKeysRejected,
  "role-mfa-session": roleMfaSessionRejected,
  "login-second-factor": loginSecondFactorRequired,
};
