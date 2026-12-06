/**
 * @file tests/unit/api/media-share-token.test.ts
 * @description Share links are capabilities: only the SHA-256 digest is
 * persisted, the raw token is returned once at creation, and read payloads
 * never echo either form back.
 *
 * Matching is hash-only against `tokenHash`. A row that still holds a raw
 * `token` does not match (fail closed) until the one-shot migration rewrites it.
 */

import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseId } from "@src/databases/db-interface";
import { createLink, hashShareToken, matchesShareToken } from "@src/utils/media/sharing";
import { redactShareLinksMetadata, toPublicShareLinks } from "@src/utils/media/share-link-public";
import { toGalleryListItem } from "@src/routes/(app)/mediagallery/gallery-list-item";
import {
  migrateShareLink,
  migrateSharedLinks,
} from "../../../scripts/migrations/2026-12-06-share-token-hash";

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    getSync: vi.fn(() => null),
    set: vi.fn(),
    coalesceQuery: vi.fn(async (_key: string, fetch: () => unknown) => fetch()),
  },
}));

import {
  handleMediaList,
  handleMediaRoutes,
  handleMediaShareRevoke,
} from "@src/routes/api/[...path]/handlers/media";

const TENANT = "tenant-A" as DatabaseId;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeLink() {
  return createLink("media-1" as DatabaseId, "user-1" as DatabaseId, { hours: 24 });
}

function requestEvent(pathname: string): Record<string, unknown> {
  return {
    request: { method: "GET" },
    url: new URL(pathname, "http://localhost"),
    locals: { user: { _id: "admin-1", isAdmin: true, permissions: ["media:read"] } },
    params: { path: pathname.replace(/^\/api\//, "") },
  };
}

describe("share-link token storage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates a link whose persisted form is only the SHA-256 digest", () => {
    const link = makeLink();
    expect(link.rawToken).toBeTruthy();
    expect(link.tokenHash).toBe(hashShareToken(link.rawToken));
    expect(link.tokenHash).not.toBe(link.rawToken);
  });

  it("matches by tokenHash only — a raw token field is never honoured", () => {
    const link = makeLink();
    const digest = hashShareToken(link.rawToken);

    expect(matchesShareToken({ tokenHash: digest }, link.rawToken)).toBe(true);

    // The removed fallbacks: a digest and a raw token stored in `token`.
    expect(matchesShareToken({ token: digest } as never, link.rawToken)).toBe(false);
    expect(matchesShareToken({ token: link.rawToken } as never, link.rawToken)).toBe(false);

    expect(matchesShareToken({ tokenHash: hashShareToken("other") }, link.rawToken)).toBe(false);
    expect(matchesShareToken({ tokenHash: digest }, "")).toBe(false);
    expect(matchesShareToken({}, link.rawToken)).toBe(false);
  });

  it("migrates a raw-token row to the digest and then matches it", () => {
    const raw = "legacy-raw-token";
    const migrated = migrateShareLink({
      token: raw,
      active: true,
      expiry: "2099-01-01T00:00:00.000Z",
    });

    expect(migrated.changed).toBe(true);
    expect(migrated.link.token).toBeUndefined();
    expect(migrated.link.expiry).toBeUndefined();
    expect(migrated.link.tokenHash).toBe(sha256(raw));
    expect(migrated.link.expiresAt).toBe("2099-01-01T00:00:00.000Z");

    // The read path accepts the rewritten row for the same raw capability.
    expect(matchesShareToken(migrated.link as { tokenHash?: string }, raw)).toBe(true);
  });

  it("keeps a digest that the transitional format stored in `token`", () => {
    const digest = sha256("legacy-raw-token");
    const migrated = migrateShareLink({ token: digest, active: true });

    expect(migrated.changed).toBe(true);
    expect(migrated.link.tokenHash).toBe(digest);
    expect(migrated.link.token).toBeUndefined();
  });

  it("is idempotent and leaves clean rows untouched", () => {
    const clean = { tokenHash: sha256("x"), active: true, expiresAt: "2099-01-01T00:00:00.000Z" };
    const once = migrateShareLink(clean);
    expect(once.changed).toBe(false);
    expect(once.link).toEqual(clean);

    const list = migrateSharedLinks([{ token: "raw-1" }, clean, null]);
    expect(list.changed).toBe(true);
    expect(matchesShareToken((list.links as Array<{ tokenHash?: string }>)[0], "raw-1")).toBe(true);
    expect(migrateSharedLinks(list.links).changed).toBe(false);
  });

  it("does not honour — or revoke — an unmigrated raw-token row", async () => {
    const metadata: Record<string, unknown> = {
      sharedLinks: [{ token: "legacy-raw-token", active: true, expiresAt: "2099-01-01T00:00:00Z" }],
    };
    const cms = {
      media: {
        findById: vi.fn(async () => ({ success: true, data: { _id: "media-legacy", metadata } })),
        patchMetadata: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
          Object.assign(metadata, patch);
          return { success: true };
        }),
      },
    } as unknown as Parameters<typeof handleMediaShareRevoke>[1];

    const event = { request: { method: "DELETE" }, url: new URL("http://localhost") };
    await expect(
      handleMediaShareRevoke(
        event as never,
        cms,
        TENANT,
        { _id: "admin-1", isAdmin: true, permissions: ["media:delete"] } as never,
        ["media", "share", "media-legacy", "legacy-raw-token"],
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(cms.media.patchMetadata).not.toHaveBeenCalled();
  });

  it("revokes a migrated link by its digest", async () => {
    const raw = "legacy-raw-token";
    const { link } = migrateShareLink({ token: raw, active: true });
    const metadata: Record<string, unknown> = { sharedLinks: [link] };
    const cms = {
      media: {
        findById: vi.fn(async () => ({ success: true, data: { _id: "media-legacy", metadata } })),
        patchMetadata: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
          Object.assign(metadata, patch);
          return { success: true };
        }),
      },
    } as unknown as Parameters<typeof handleMediaShareRevoke>[1];

    const event = { request: { method: "DELETE" }, url: new URL("http://localhost") };
    await handleMediaShareRevoke(
      event as never,
      cms,
      TENANT,
      { _id: "admin-1", isAdmin: true, permissions: ["media:delete"] } as never,
      ["media", "share", "media-legacy", raw],
    );

    const links = metadata.sharedLinks as Array<{ active?: boolean }>;
    expect(links[0]?.active).toBe(false);
  });
});

describe("share-link read redaction", () => {
  it("reduces stored links to a non-secret summary", () => {
    const summary = toPublicShareLinks([
      {
        token: "raw-capability",
        tokenHash: "digest",
        passwordHash: "scrypt$salt$hash",
        active: true,
        downloadCount: 3,
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    expect(summary).toHaveLength(1);
    expect(summary[0]).toEqual({
      active: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      downloadCount: 3,
      expiresAt: "2099-01-01T00:00:00.000Z",
      passwordProtected: true,
    });
    expect(JSON.stringify(summary)).not.toContain("raw-capability");
    expect(JSON.stringify(summary)).not.toContain("digest");
  });

  it("redacts sharedLinks without touching sibling metadata", () => {
    const metadata = redactShareLinksMetadata({
      alt: "kept",
      sharedLinks: [{ tokenHash: "digest", active: true }],
    });
    expect(metadata.alt).toBe("kept");
    const links = metadata.sharedLinks as Array<Record<string, unknown>>;
    expect(links[0]).not.toHaveProperty("tokenHash");
    expect(links[0]).not.toHaveProperty("token");
  });

  it("never carries a token into the gallery SSR row", () => {
    const row = toGalleryListItem({
      _id: "media-1",
      filename: "hero.png",
      hash: "file-hash",
      mimeType: "image/png",
      path: "hero.png",
      metadata: {
        alt: "Hero",
        sharedLinks: [{ token: "raw-capability", tokenHash: "digest", active: true }],
      },
    });
    expect(row?.metadata.alt).toBe("Hero");
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("raw-capability");
    expect(serialized).not.toContain("digest");
  });

  it("strips share capabilities from a media LIST payload", async () => {
    const cms = {
      media: {
        find: vi.fn(async () => ({
          success: true,
          data: [
            {
              _id: "media-1",
              metadata: {
                alt: "Hero",
                sharedLinks: [
                  { tokenHash: "digest-secret", active: true, expiresAt: "2099-01-01T00:00:00Z" },
                ],
              },
            },
          ],
        })),
      },
    } as unknown as Parameters<typeof handleMediaList>[1];

    const event = requestEvent("/api/media/list");
    const response = await handleMediaList(event as never, cms, TENANT, event.url as URL);
    const body = (await (response as unknown as { json: () => Promise<unknown> }).json()) as {
      data?: Array<{ metadata?: Record<string, unknown> }>;
    };

    expect(JSON.stringify(body)).not.toContain("digest-secret");
    expect(body.data?.[0]?.metadata?.alt).toBe("Hero");
  });

  it("strips share capabilities from a media GET payload", async () => {
    const cms = {
      media: {
        findById: vi.fn(async () => ({
          success: true,
          data: {
            _id: "media-1",
            metadata: {
              alt: "Hero",
              sharedLinks: [{ tokenHash: "digest-secret", active: true }],
            },
          },
        })),
      },
    } as unknown as Parameters<typeof handleMediaRoutes>[1];

    const event = requestEvent("/api/media/media-1");
    const response = await handleMediaRoutes(event as never, cms, TENANT, ["media", "media-1"]);
    const body = (await adminJson(response)) as { data?: { metadata?: Record<string, unknown> } };

    expect(JSON.stringify(body)).not.toContain("digest-secret");
    expect(body.data?.metadata?.alt).toBe("Hero");
  });
});

async function adminJson(response: unknown): Promise<unknown> {
  return (response as { json: () => Promise<unknown> }).json();
}
