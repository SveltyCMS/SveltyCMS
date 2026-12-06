/**
 * @file src/utils/media/share-link-public.ts
 * @description Client-safe projection of `media.metadata.sharedLinks`.
 *
 * A persisted share link is a capability: whoever holds the token can download
 * the asset. Read APIs (list/get/batch-get/gallery DTO) therefore must never
 * echo the token back. The raw token is returned exactly once, by the creation
 * endpoint; after that the record keeps only a hash, and this module reduces
 * each entry to non-secret metadata.
 *
 * No `node:crypto` here — the gallery DTO is also built for SSR payloads.
 */

export interface PublicShareLinkSummary {
  active?: boolean;
  createdAt?: string;
  downloadCount?: number;
  expiresAt?: string | null;
  expiry?: string | null;
  /** The link is password-gated; the password hash itself never leaves the DB. */
  passwordProtected: boolean;
}

/** Fields that identify a usable capability or its verifier. */
const SECRET_SHARE_LINK_KEYS = new Set(["token", "tokenHash", "passwordHash"]);

/**
 * Maps one stored link to its public summary. Returns `null` for values that
 * are not objects so a malformed row cannot leak through a spread.
 */
export function toPublicShareLink(link: unknown): PublicShareLinkSummary | null {
  if (!link || typeof link !== "object" || Array.isArray(link)) return null;
  const source = link as Record<string, unknown>;
  return {
    active: typeof source.active === "boolean" ? source.active : undefined,
    createdAt: typeof source.createdAt === "string" ? source.createdAt : undefined,
    downloadCount: typeof source.downloadCount === "number" ? source.downloadCount : undefined,
    expiresAt:
      typeof source.expiresAt === "string" || source.expiresAt === null
        ? (source.expiresAt as string | null)
        : undefined,
    expiry:
      typeof source.expiry === "string" || source.expiry === null
        ? (source.expiry as string | null)
        : undefined,
    passwordProtected: typeof source.passwordHash === "string" && source.passwordHash.length > 0,
  };
}

/** Public projection of a `sharedLinks` array. */
export function toPublicShareLinks(links: unknown): PublicShareLinkSummary[] {
  if (!Array.isArray(links)) return [];
  return links.map(toPublicShareLink).filter((link): link is PublicShareLinkSummary => !!link);
}

/**
 * Rebuilds a metadata blob with `sharedLinks` reduced to public summaries.
 * Every other metadata key is preserved by reference.
 */
export function redactShareLinksMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  if (!("sharedLinks" in metadata)) return metadata;
  const rest = { ...metadata };
  delete rest.sharedLinks;
  return { ...rest, sharedLinks: toPublicShareLinks(metadata.sharedLinks) };
}

/** True when a stored link still carries any secret-shaped key. */
export function hasShareLinkSecrets(link: unknown): boolean {
  if (!link || typeof link !== "object" || Array.isArray(link)) return false;
  return Object.keys(link as Record<string, unknown>).some((key) =>
    SECRET_SHARE_LINK_KEYS.has(key),
  );
}
