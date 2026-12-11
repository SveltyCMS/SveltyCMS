/**
 * @file src/utils/security/read-surface.ts
 * @description Threat classification for a read-only request surface.
 *
 * The payload scanner's `hasPayloadSqli()` treats **any** apostrophe as critical
 * SQL injection. Applying it to a query string makes a normal search for
 * `O'Neil` look like an attack, and the response service IP-blocks on critical.
 * Free-text search is parameterized, so only the pathname is scanned with the
 * strict payload rules; the query string uses the URL rules (XSS, credential
 * keys, template injection) which do not flag punctuation.
 *
 * ### Features:
 * - Pathname gets the full payload scan (traversal, commands, polyglots)
 * - Search string never runs the quote/keyword SQL heuristics
 * - Never escalates a query-string match to the `critical` IP-block path
 */

import { scanPayload, scanUrl, type ThreatLevel } from "@src/services/security/threat-scan";

const RANK: Record<ThreatLevel, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

function higher(a: ThreatLevel, b: ThreatLevel): ThreatLevel {
  return RANK[b] > RANK[a] ? b : a;
}

/**
 * Classify a read (GET/HEAD/OPTIONS) request.
 *
 * `search` is the raw query string including the leading `?` (or empty).
 * The returned level is never `critical` from the search portion: the URL rules
 * stop at `high`, so a false positive cannot poison per-IP state.
 */
export function scanReadSurface(pathname: string, search: string): ThreatLevel {
  const pathThreat = scanPayload(pathname, pathname.includes("/scim/"));
  if (pathThreat === "critical") return pathThreat;
  return higher(pathThreat, scanUrl(`${pathname}${search}`));
}
