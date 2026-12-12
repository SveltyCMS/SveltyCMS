/**
 * @file src/components/site/ab-exposure.ts
 * @description Client-side exposure beacon for the public site's A/B render path.
 *
 * The site loader resolves a variant server-side and returns it as
 * `data.abVariant`; this helper posts the placement back to
 * `POST /api/plugins/ab-testing/assign` so the plugin records the exposure. The
 * server re-resolves the assignment from the placement and the httpOnly
 * `ab-visitor` cookie the loader minted — the client sends no visitor id, no
 * experiment payload and no PII.
 *
 * Delivery is best-effort: the first call per experiment marks the session
 * before the request starts, so a network failure or a non-2xx (consent
 * withdrawn, plugin disabled) is swallowed and never retried in that session.
 *
 * Features:
 * - One POST per experiment per tab session (`sessionStorage` marker)
 * - Same-origin CSRF-aware headers (`clientJsonHeaders`) + `keepalive`
 * - Idempotent even without `sessionStorage` (in-memory fallback)
 * - Failures are debug-logged only; nothing surfaces to the visitor
 */

import { logger } from "@utils/logger";
import { clientJsonHeaders } from "@utils/security/client-csrf";

/** Session-storage key prefix; the suffix is the experiment id. */
export const AB_EXPOSURE_STORAGE_PREFIX = "ab-exposure:";

/** Placement request body accepted by the assign route (nothing else is sent). */
export interface AbExposureTarget {
  /** Page-slug placement the loader resolved the variant for. */
  placement: string;
  /** Experiment identity; also the once-per-session idempotency key. */
  experimentId: string;
}

/** Minimal fetch surface the beacon needs (easier to inject in tests). */
export type AbExposureFetch = (input: string, init: RequestInit) => Promise<Response>;

/** Injectable boundaries so the beacon can be tested without a browser. */
export interface AbExposureDeps {
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  fetchImpl?: AbExposureFetch;
  headers?: () => Record<string, string>;
}

const ASSIGN_ENDPOINT = "/api/plugins/ab-testing/assign";

/** Fallback marker set when `sessionStorage` is unavailable or write-blocked. */
const recordedThisSession = new Set<string>();

function resolveStorage(
  explicit: Pick<Storage, "getItem" | "setItem"> | null | undefined,
): Pick<Storage, "getItem" | "setItem"> | null {
  if (explicit !== undefined) return explicit;
  try {
    return typeof window !== "undefined" ? globalThis.sessionStorage : null;
  } catch (err) {
    logger.debug("[ab-exposure] sessionStorage unavailable; using in-memory guard", { err });
    return null;
  }
}

function hasRecorded(key: string, storage: Pick<Storage, "getItem" | "setItem"> | null): boolean {
  if (recordedThisSession.has(key)) return true;
  if (!storage) return false;
  try {
    return storage.getItem(key) !== null;
  } catch (err) {
    logger.debug("[ab-exposure] sessionStorage read failed", { err });
    return false;
  }
}

function markRecorded(key: string, storage: Pick<Storage, "getItem" | "setItem"> | null): void {
  if (!storage) {
    recordedThisSession.add(key);
    return;
  }
  try {
    storage.setItem(key, "1");
  } catch (err) {
    logger.debug("[ab-exposure] sessionStorage write failed", { err });
    recordedThisSession.add(key);
  }
}

/**
 * Record at most one exposure per experiment per session. Resolves once the
 * request settles (success or failure) but never rejects — callers can fire and
 * forget with `void`.
 */
export function recordAbExposure(
  target: AbExposureTarget,
  deps: AbExposureDeps = {},
): Promise<void> {
  const placement = target.placement.trim();
  if (!placement || !target.experimentId) return Promise.resolve();

  const key = `${AB_EXPOSURE_STORAGE_PREFIX}${target.experimentId}`;
  const storage = resolveStorage(deps.storage);
  if (hasRecorded(key, storage)) return Promise.resolve();
  // Mark before the request: a failed beacon must not replay on every render.
  markRecorded(key, storage);

  const fetchImpl = deps.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  if (!fetchImpl) return Promise.resolve();

  let pending: Promise<Response>;
  try {
    pending = fetchImpl(ASSIGN_ENDPOINT, {
      method: "POST",
      headers: (deps.headers ?? clientJsonHeaders)(),
      // Only the placement: the server re-resolves the experiment/variant from
      // the placement and the httpOnly visitor cookie. No secrets, no PII.
      body: JSON.stringify({ placement }),
      credentials: "same-origin",
      keepalive: true,
    });
  } catch (err) {
    logger.debug("[ab-exposure] exposure request could not start", { err });
    return Promise.resolve();
  }

  return pending.then(
    (response) => {
      if (!response.ok) {
        logger.debug("[ab-exposure] exposure not recorded", {
          status: response.status,
          experimentId: target.experimentId,
        });
      }
    },
    (err: unknown) => {
      logger.debug("[ab-exposure] exposure request failed", { err });
    },
  );
}
