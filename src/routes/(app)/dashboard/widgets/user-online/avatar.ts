/**
 * @file src/routes/(app)/dashboard/widgets/user-online/avatar.ts
 * @description Avatar presentation for the Online Users widget.
 *
 * Features:
 * - uses only the user's stored avatar URL
 * - local initials fallback (no third-party request)
 *
 * Only the user's stored avatar is rendered. The previous implementation sent a
 * base64 slice of the user's email to gravatar.com, leaking identifiable data to
 * a third party (and the avatars were blocked by the CSP anyway). Users without
 * a stored avatar fall back to initials rendered locally.
 */

export interface AvatarUser {
  name?: string | null;
  avatarUrl?: string | null;
}

/** Two-letter initials, safely derived from a display name. */
export function getInitials(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return parts
    .map((part) => part[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}

/** The stored avatar URL, or `null` when the widget must render initials. */
export function getAvatarUrl(user: AvatarUser | null | undefined): string | null {
  const url = user?.avatarUrl?.trim();
  return url ? url : null;
}
