/**
 * @file src/routes/api/[...path]/field-redaction-gate.ts
 * @description Decide whether a dispatcher response must skip the pre-redaction turbo cache.
 *
 * The dispatcher stashes `locals.apiBody` before `handleTokenResolution` applies
 * field-level access control. A restricted collection response must therefore not
 * be warmed from that pre-redaction body; it falls through to the pipeline, which
 * redacts and only then caches the filtered payload.
 *
 * Features:
 * - Admin fast path
 * - Namespace scope (`collections` / `content` only)
 * - Cached FIELD_PERMISSIONS lookup via `getAllowedFieldSet()`
 */

import { getAllowedFieldSet } from "@src/services/security/field-permission-service";

/** True when the response is a restricted collection view that must not be cached raw. */
export function responseRequiresFieldRedaction(
  segments: string[],
  user: { role?: string } | null | undefined,
  isAdmin: boolean,
): boolean {
  if (isAdmin) return false;
  const namespace = segments[0];
  if (namespace !== "collections" && namespace !== "content") return false;
  const collectionId = segments[1];
  return Boolean(collectionId) && getAllowedFieldSet(collectionId, user?.role) !== null;
}
