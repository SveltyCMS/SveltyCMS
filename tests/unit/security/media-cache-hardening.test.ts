/**
 * @file tests/unit/security/media-cache-hardening.test.ts
 * @description Focused regression tests for Wave B media, transcoding, sniffer,
 * symlink/SSRF containment, and L1/L2 cache isolation hardening.
 *
 * Features:
 * - Derivative size-key private-media gate enforcement & fail-closed unresolved lookup
 * - Tenant + hash scoped HLS/MP4 video transcoding storage paths
 * - Recursive share-link hash redaction in `GET /api/media/search`
 * - FLAC policy revision, role downgrade, and `/api/media/share` `no-store` cache isolation
 * - 2048-byte comment/whitespace-padded HTML/XML/SVG sniffing & streaming SVG guard
 * - `realpath()` symlink containment in local storage & bulk archive + awaited `validateEgressUrl`
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/databases/db-interface";
import { createMockEvent } from "../hooks/hooks-fixtures";
import { createMockRequestEvent } from "../utils/mock-event";

// ─── Hoisted Mocks ────────────────────────────────────────────────────────────

const getByHash = vi.hoisted(() =>
  vi.fn<
    (
      hash: string,
      opts?: { tenantId?: string },
    ) => Promise<{ success: boolean; data: { access?: string } | null }>
  >(async () => ({ success: true, data: null })),
);

const mockSaveFile = vi.hoisted(() =>
  vi.fn<(data: Buffer, relPath: string) => Promise<string>>(
    async (_data, relPath) => `/files/${relPath}`,
  ),
);
const mockGetFile = vi.hoisted(() =>
  vi.fn<(relPath: string) => Promise<Buffer>>(async () => Buffer.from("fake-video-bytes")),
);

const mockValidateEgressUrl = vi.hoisted(() =>
  vi.fn<(url: string) => Promise<void>>(async () => undefined),
);
const mockSafeFetch = vi.hoisted(() =>
  vi.fn(async () => ({ success: true, body: Buffer.from("cloud-bytes") })),
);

const mockSpawn = vi.hoisted(() =>
  vi.fn((_bin: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    queueMicrotask(async () => {
      try {
        if (args[0] === "-version") {
          child.emit("exit", 0);
          return;
        }
        const outArg = args[args.length - 1];
        if (outArg) {
          await mkdir(path.dirname(outArg), { recursive: true });
          await writeFile(outArg, outArg.endsWith(".m3u8") ? "#EXTM3U\n" : "mp4-bytes");
        }
        child.emit("exit", 0);
      } catch (err) {
        child.emit("error", err);
      }
    });
    return child;
  }),
);

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    media: {
      files: {
        getByHash,
      },
    },
  },
  getPrivateEnv: () => ({}),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => true,
  resetMultiTenantCache: () => {},
}));

vi.mock("node:child_process", () => ({
  spawn: mockSpawn,
}));

vi.mock("@utils/media/media-storage.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/media/media-storage.server")>();
  return {
    ...actual,
    getFile: mockGetFile,
    saveFile: mockSaveFile,
  };
});

vi.mock("@utils/egress-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/egress-guard")>();
  return {
    ...actual,
    validateEgressUrl: mockValidateEgressUrl,
    safeFetch: mockSafeFetch,
  };
});

vi.mock("@src/services/core/settings-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/core/settings-service")>();
  return {
    ...actual,
    getPrivateSettingSync: (key: string) =>
      key === "JWT_SECRET_KEY"
        ? "test-jwt-secret-key-for-wave-b-unit-tests"
        : actual.getPrivateSettingSync(key as never),
  };
});

// ─── Subject Imports (after mocks) ────────────────────────────────────────────

import { GET as filesGET, _clearMediaAccessCache } from "@src/routes/files/[...path]/+server";
import { handleMediaTranscode } from "@src/routes/api/[...path]/handlers/media-transcode";
import { redactMediaPayload } from "@src/routes/api/[...path]/handlers/media/shared";
import { handleMediaSearch } from "@src/routes/api/[...path]/handlers/media/search";
import { handleMediaShareDownload } from "@src/routes/api/[...path]/handlers/media";
import { hashSharePassword } from "@src/utils/media/share-link-hash.server";
import { hashShareToken } from "@src/utils/media/sharing";
import {
  getFlacPolicyRev,
  invalidateFieldPermissionCache,
} from "@src/services/security/field-permission-service";
import {
  buildUserResponseCacheKey,
  generateContentEtag,
  responseCache,
} from "@src/services/cache/response-cache";
import { buildUserCacheKey } from "@utils/hook-utils";
import { handleTurboGet } from "@src/hooks/handle-turbo-get";
import { handleApiRequests } from "@src/hooks/handle-api-requests";
import { cacheService } from "@src/databases/cache/cache-service";
import {
  clearTurboAuthCache,
  getTurboAuthContext,
  setTurboAuthContext,
} from "@src/databases/auth/turbo-auth-cache";
import { hasSvgMarkupInHead, sniffMimeType } from "@src/utils/media/slim-sniffer.server";
import { CloudinaryStorageAdapter, LocalStorageAdapter } from "@src/utils/media/storage-adapters";
import { createBulkArchive } from "@src/utils/media/sharing";
import type { StoredMedia } from "@src/utils/media/media-models";

// ─── Test Fixtures ────────────────────────────────────────────────────────────

const TEMP_ROOT = await mkdtemp(path.join(os.tmpdir(), "svelty-wave-b-"));
const MEDIA_ROOT = path.join(TEMP_ROOT, "media");
const OUTSIDE_DIR = path.join(TEMP_ROOT, "outside");
const ARCHIVE_OUT_DIR = path.join(TEMP_ROOT, "archives");
const PREVIOUS_MEDIA_FOLDER = process.env.MEDIA_FOLDER;

const HASH_PRIVATE = "1".repeat(32);
const HASH_PROTECTED = "2".repeat(32);
const HASH_MISSING = "3".repeat(32);

function makeFilesEvent(
  relativePath: string,
  options: { tenantId?: string | null; isAdmin?: boolean; authenticated?: boolean } = {},
): RequestEvent {
  const isAdmin = options.isAdmin === true;
  const user = isAdmin
    ? { _id: "admin-1", email: "admin@test.local", role: "admin", isAdmin: true }
    : options.authenticated
      ? { _id: "user-1", email: "user@test.local", role: "editor", isAdmin: false }
      : null;
  const event = createMockEvent(`/files/${relativePath}`, {
    method: "GET",
    ...(options.tenantId ? { tenantId: options.tenantId } : {}),
    user,
  });
  (event.params as Record<string, string>).path = relativePath;
  event.locals.tenantId = (options.tenantId ?? undefined) as never;
  event.locals.isAdmin = isAdmin;
  return event;
}

beforeAll(async () => {
  process.env.MEDIA_FOLDER = MEDIA_ROOT;
  await mkdir(MEDIA_ROOT, { recursive: true });
  await mkdir(OUTSIDE_DIR, { recursive: true });
  await mkdir(ARCHIVE_OUT_DIR, { recursive: true });

  const fixtureFiles: Array<[string, string]> = [
    [`global/thumbnail/secret-${HASH_PRIVATE}.webp`, "private-thumb-bytes"],
    [`tenant-a/md/protected-${HASH_PROTECTED}.webp`, "protected-md-bytes"],
    [`global/sm/no-hash-here.webp`, "no-hash-bytes"],
    [`global/lg/orphan-${HASH_MISSING}.webp`, "orphan-bytes"],
  ];
  for (const [rel, body] of fixtureFiles) {
    const abs = path.join(MEDIA_ROOT, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  await writeFile(path.join(OUTSIDE_DIR, "secret.txt"), "top-secret-outside");
});

afterAll(async () => {
  if (PREVIOUS_MEDIA_FOLDER === undefined) delete process.env.MEDIA_FOLDER;
  else process.env.MEDIA_FOLDER = PREVIOUS_MEDIA_FOLDER;
  await rm(TEMP_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  _clearMediaAccessCache();
  clearTurboAuthCache();
  responseCache.clearLocal();
});

// ─── 1. Private/protected media gate on thumbnails/derivatives ───────────────

describe("1. Private/protected media gate on derivative size-key paths", () => {
  it("blocks unauthenticated access to a private thumbnail derivative", async () => {
    getByHash.mockResolvedValueOnce({ success: true, data: { access: "private" } });

    const res = await filesGET(
      makeFilesEvent(`global/thumbnail/secret-${HASH_PRIVATE}.webp`, {
        authenticated: false,
      }),
    );

    expect(res.status).toBe(403);
    expect(getByHash).toHaveBeenCalledWith(HASH_PRIVATE, undefined);
  });

  it("allows owning-tenant authenticated access to a protected md derivative", async () => {
    getByHash.mockResolvedValueOnce({ success: true, data: { access: "protected" } });

    const res = await filesGET(
      makeFilesEvent(`tenant-a/md/protected-${HASH_PROTECTED}.webp`, {
        tenantId: "tenant-a",
        authenticated: true,
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("protected-md-bytes");
    expect(getByHash).toHaveBeenCalledWith(HASH_PROTECTED, { tenantId: "tenant-a" });
  });

  it("fails closed with 403 when a derivative path lacks a resolvable hex hash", async () => {
    const res = await filesGET(
      makeFilesEvent("global/sm/no-hash-here.webp", { authenticated: true, tenantId: "global" }),
    );

    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("DERIVATIVE_ACCESS_DENIED");
    expect(getByHash).not.toHaveBeenCalled();
  });

  it("fails closed with 403 when a derivative hash has no matching DB media record", async () => {
    getByHash.mockResolvedValueOnce({ success: true, data: null });

    const res = await filesGET(
      makeFilesEvent(`global/lg/orphan-${HASH_MISSING}.webp`, {
        authenticated: true,
        tenantId: "global",
      }),
    );

    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("DERIVATIVE_ACCESS_DENIED");
  });
});

// ─── 2. Tenant + hash scoped HLS/MP4 transcoding storage paths ───────────────

describe("2. Transcoded HLS/MP4 storage isolation under {tenant}/{hash}/...", () => {
  const VIDEO_HASH = "a".repeat(32);

  function createTranscodeCms() {
    return {
      media: {
        findById: vi.fn().mockResolvedValue({
          success: true,
          data: {
            _id: "vid-1",
            type: "video",
            hash: VIDEO_HASH,
            filename: "demo.mp4",
            mimeType: "video/mp4",
            size: 1024,
            path: `tenant-x/${VIDEO_HASH}/original/demo.mp4`,
            metadata: {},
          },
        }),
        patchMetadata: vi.fn().mockResolvedValue({ success: true }),
      },
    };
  }

  it("stores HLS playlists under {tenantId}/{media.hash}/hls/...", async () => {
    const cms = createTranscodeCms();
    const event = createMockRequestEvent({
      method: "POST",
      url: "http://localhost/api/media/transcode",
      body: { mediaId: "vid-1", format: "hls", resolutions: ["720p"] },
      user: { _id: "admin-1", isAdmin: true },
    });

    const res = await handleMediaTranscode(
      event,
      cms as never,
      "tenant-x" as unknown as DatabaseId,
      { _id: "admin-1", isAdmin: true },
    );
    expect(res.status).toBe(202);

    // Wait for background transcode promise to finish
    await vi.waitFor(() => {
      expect(mockSaveFile).toHaveBeenCalledWith(
        expect.any(Buffer),
        `tenant-x/${VIDEO_HASH}/hls/master.m3u8`,
      );
    });
    expect(mockSaveFile).toHaveBeenCalledWith(
      expect.any(Buffer),
      `tenant-x/${VIDEO_HASH}/hls/v720/index.m3u8`,
    );
  });

  it("stores transcoded MP4 under {tenantId}/{media.hash}/transcoded/output.mp4", async () => {
    const cms = createTranscodeCms();
    const event = createMockRequestEvent({
      method: "POST",
      url: "http://localhost/api/media/transcode",
      body: { mediaId: "vid-1", format: "mp4", resolutions: ["720p"] },
      user: { _id: "admin-1", isAdmin: true },
    });

    const res = await handleMediaTranscode(
      event,
      cms as never,
      "tenant-x" as unknown as DatabaseId,
      { _id: "admin-1", isAdmin: true },
    );
    expect(res.status).toBe(202);

    await vi.waitFor(() => {
      expect(mockSaveFile).toHaveBeenCalledWith(
        expect.any(Buffer),
        `tenant-x/${VIDEO_HASH}/transcoded/output.mp4`,
      );
    });
  });
});

// ─── 3. GET /api/media/search share-link hash redaction ──────────────────────

describe("3. Recursive share-link hash redaction in media search", () => {
  it("strips tokenHash and passwordHash from arrays of MediaItems", () => {
    const items = [
      {
        _id: "m1",
        filename: "a.png",
        metadata: {
          sharedLinks: [
            {
              active: true,
              downloadCount: 2,
              expiresAt: "2099-01-01T00:00:00.000Z",
              tokenHash: "secret-token-hash",
              passwordHash: "secret-password-hash",
            },
          ],
        },
      },
    ];

    const redacted = redactMediaPayload(items);
    const link = redacted[0]?.metadata?.sharedLinks?.[0] as Record<string, unknown>;
    expect(link).toBeDefined();
    expect(link.active).toBe(true);
    expect(link.downloadCount).toBe(2);
    expect(link.tokenHash).toBeUndefined();
    expect(link.passwordHash).toBeUndefined();
  });

  it("redacts tokenHash and passwordHash in handleMediaSearch responses", async () => {
    const cms = {
      db: {
        crud: {
          findMany: vi.fn().mockResolvedValue({
            success: true,
            data: [
              {
                _id: "m-search-1",
                filename: "report.pdf",
                mimeType: "application/pdf",
                size: 512,
                path: "global/abc/original/report.pdf",
                metadata: {
                  sharedLinks: [
                    {
                      active: true,
                      downloadCount: 1,
                      tokenHash: "leaked-token-digest",
                      passwordHash: "leaked-pw-digest",
                    },
                  ],
                },
              },
            ],
          }),
        },
      },
    };
    const url = new URL("http://localhost/api/media/search?filename=report");
    const event = createMockRequestEvent({
      method: "GET",
      url: url.toString(),
      user: { _id: "admin-1", isAdmin: true },
    });

    const res = await handleMediaSearch(
      event,
      cms as never,
      "global" as unknown as DatabaseId,
      url,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data?: { files?: Array<{ metadata?: { sharedLinks?: Array<Record<string, unknown>> } }> };
    };
    const link = json.data?.files?.[0]?.metadata?.sharedLinks?.[0];
    expect(link).toBeDefined();
    expect(link?.tokenHash).toBeUndefined();
    expect(link?.passwordHash).toBeUndefined();
  });
});

// ─── 4. FLAC policy rev, role downgrade & /api/media/share cache isolation ───

describe("4. FLAC policy rev, role downgrade & /api/media/share cache isolation", () => {
  it("bumps flacPolicyRev monotonically and invalidates L1/L2 cache keys", () => {
    const revBefore = getFlacPolicyRev();
    const l1Before = buildUserResponseCacheKey("/api/collections/posts", "", "u1", {
      role: "editor",
      permRev: 1,
    });
    const l2Before = buildUserCacheKey("/api/collections/posts", "", "u1", {
      role: "editor",
      permRev: 1,
      flacPolicyRev: revBefore,
    });

    invalidateFieldPermissionCache();
    const revAfter = getFlacPolicyRev();
    expect(revAfter).toBeGreaterThan(revBefore);

    const l1AfterFlac = buildUserResponseCacheKey("/api/collections/posts", "", "u1", {
      role: "editor",
      permRev: 1,
    });
    const l2AfterFlac = buildUserCacheKey("/api/collections/posts", "", "u1", {
      role: "editor",
      permRev: 1,
      flacPolicyRev: revAfter,
    });
    const l1AfterRoleDowngrade = buildUserResponseCacheKey("/api/collections/posts", "", "u1", {
      role: "viewer",
      permRev: 1,
    });

    expect(l1AfterFlac).not.toBe(l1Before);
    expect(l2AfterFlac).not.toBe(l2Before);
    expect(l1AfterRoleDowngrade).not.toBe(l1AfterFlac);
  });

  it("misses warm Turbo L1 entry after FLAC policy invalidation or role downgrade", async () => {
    const sessionId = "sess-flac-role-1";
    const adminUser = {
      _id: "user-flac-1",
      email: "u@test.local",
      role: "admin",
      isAdmin: true,
    };
    setTurboAuthContext(sessionId, adminUser as never, [], "t1" as unknown as DatabaseId);
    const ctx = getTurboAuthContext(sessionId);
    const body = JSON.stringify({ secretField: "admin-only" });
    const key = buildUserResponseCacheKey("/api/collections/posts", "", adminUser._id, {
      role: ctx?.role,
      permRev: ctx?.permRev,
    });
    responseCache.set(key, { body, etag: generateContentEtag(body) }, 60_000, "t1");

    // 1. After FLAC invalidation, handleTurboGet must MISS and invoke resolve()
    invalidateFieldPermissionCache();
    const resolveAfterFlac = vi.fn(async () => new Response("fresh-after-flac"));
    const resFlac = await handleTurboGet({
      event: createMockEvent("/api/collections/posts", {
        method: "GET",
        sessionCookie: sessionId,
        tenantId: "t1",
      }),
      resolve: resolveAfterFlac,
    } as never);
    expect(resolveAfterFlac).toHaveBeenCalledOnce();
    expect(await resFlac.text()).toBe("fresh-after-flac");

    // 2. Re-warm under admin, then downgrade role to editor -> must MISS
    const keyAdmin = buildUserResponseCacheKey("/api/collections/posts", "", adminUser._id, {
      role: "admin",
      permRev: ctx?.permRev,
    });
    responseCache.set(keyAdmin, { body, etag: generateContentEtag(body) }, 60_000, "t1");
    setTurboAuthContext(
      sessionId,
      { ...adminUser, role: "editor", isAdmin: false } as never,
      [{ _id: "editor", name: "editor", permissions: ["collections:read"] }] as never,
      "t1" as unknown as DatabaseId,
    );

    const resolveAfterDowngrade = vi.fn(async () => new Response("fresh-editor"));
    const resDowngrade = await handleTurboGet({
      event: createMockEvent("/api/collections/posts", {
        method: "GET",
        sessionCookie: sessionId,
        tenantId: "t1",
      }),
      resolve: resolveAfterDowngrade,
    } as never);
    expect(resolveAfterDowngrade).toHaveBeenCalledOnce();
    expect(await resDowngrade.text()).toBe("fresh-editor");
  });

  it("sets Cache-Control: private, no-store on passwordRequired share response and never caches it", async () => {
    const rawToken = "share-token-test-123";
    const passwordHash = await hashSharePassword("correct-horse-battery");
    const cms = {
      media: {
        findById: vi.fn().mockResolvedValue({
          success: true,
          data: {
            _id: "m-share-1",
            filename: "secret.pdf",
            path: "global/abc/original/secret.pdf",
            metadata: {
              sharedLinks: [
                {
                  active: true,
                  tokenHash: hashShareToken(rawToken),
                  passwordHash,
                  downloadCount: 0,
                  expiresAt: "2099-01-01T00:00:00.000Z",
                },
              ],
            },
          },
        }),
      },
    };

    const shareEvent = createMockRequestEvent({
      method: "GET",
      url: `http://localhost/api/media/share?id=m-share-1&token=${rawToken}`,
    });
    const shareRes = await handleMediaShareDownload(
      shareEvent,
      cms as never,
      "global" as unknown as DatabaseId,
    );
    expect(shareRes.status).toBe(200);
    expect(shareRes.headers.get("cache-control")).toBe("private, no-store");
    const shareJson = (await shareRes.json()) as { data?: { passwordRequired?: boolean } };
    expect(shareJson.data?.passwordRequired).toBe(true);

    // Ensure handleApiRequests never caches Cache-Control: no-store responses
    const setSpy = vi.spyOn(cacheService, "set");
    const respCacheSetSpy = vi.spyOn(responseCache, "set");
    const apiEvent = createMockEvent("/api/collections/posts", {
      method: "GET",
      user: { _id: "admin-1", role: "admin", isAdmin: true },
      tenantId: "t1",
    });
    const noStoreRes = await handleApiRequests({
      event: apiEvent,
      resolve: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "private, no-store",
          },
        }),
    } as never);
    expect(noStoreRes.status).toBe(200);
    expect(respCacheSetSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
    setSpy.mockRestore();
    respCacheSetSpy.mockRestore();
  });
});

// ─── 5. 256-byte sniff window bypass ─────────────────────────────────────────

describe("5. 2048-byte sniff window with comment & whitespace stripping", () => {
  const padding = " ".repeat(120) + `<!-- ${"x".repeat(400)} -->\n  `;

  it("detects padded SVG beyond 256 bytes in sniffMimeType and hasSvgMarkupInHead", () => {
    const paddedSvg = Buffer.from(
      `${padding}<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
      "utf-8",
    );
    expect(paddedSvg.indexOf("<svg")).toBeGreaterThan(500);
    expect(sniffMimeType(paddedSvg)).toEqual({ ext: "svg", mime: "image/svg+xml" });
    expect(hasSvgMarkupInHead(paddedSvg)).toBe(true);
  });

  it("detects padded HTML and XML declarations beyond 256 bytes", () => {
    const paddedHtml = Buffer.from(`${padding}<!DOCTYPE html><html><body>xss</body></html>`);
    const paddedXml = Buffer.from(`${padding}<?xml version="1.0"?><svg></svg>`);
    expect(sniffMimeType(paddedHtml)).toEqual({ ext: "html", mime: "text/html" });
    expect(sniffMimeType(paddedXml)).toEqual({ ext: "svg", mime: "image/svg+xml" });
  });

  it("returns false from hasSvgMarkupInHead for clean PNG binary headers", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(hasSvgMarkupInHead(png)).toBe(false);
  });
});

// ─── 6. realpath() symlink containment + awaited validateEgressUrl ───────────

describe("6. realpath() symlink containment and awaited validateEgressUrl", () => {
  const adapter = new LocalStorageAdapter();

  it("blocks LocalStorageAdapter.download/remove/removeDirectory through symlink escaping mediaRoot", async () => {
    const linkDir = path.join(MEDIA_ROOT, "escape-link");
    // Junctions work on Windows without elevated privileges; dir symlinks work on POSIX.
    await symlink(OUTSIDE_DIR, linkDir, process.platform === "win32" ? "junction" : "dir");

    await expect(adapter.download("escape-link/secret.txt")).rejects.toThrow(/symlink|media root/i);
    await expect(adapter.remove("escape-link/secret.txt")).rejects.toThrow(/symlink|media root/i);
    await expect(adapter.removeDirectory("escape-link")).rejects.toThrow(/symlink|media root/i);

    // Outside file must remain untouched
    expect(await readFile(path.join(OUTSIDE_DIR, "secret.txt"), "utf-8")).toBe(
      "top-secret-outside",
    );
  });

  it("handles ENOENT gracefully in LocalStorageAdapter.remove and removeDirectory", async () => {
    await expect(adapter.remove("nonexistent/file.txt")).resolves.toBeUndefined();
    await expect(adapter.removeDirectory("nonexistent-dir")).resolves.toBeUndefined();
  });

  it("blocks symlink traversal in createBulkArchive", async () => {
    const escaped: StoredMedia = {
      _id: "m-esc" as unknown as DatabaseId,
      type: "document",
      filename: "secret.txt",
      originalFilename: "secret.txt",
      url: "/files/escape-link/secret.txt",
      path: "escape-link/secret.txt",
      size: 18,
      mimeType: "text/plain",
      hash: "4".repeat(32),
      metadata: {},
      createdAt: "2026-01-01T00:00:00.000Z" as StoredMedia["createdAt"],
      createdBy: "u-test" as unknown as DatabaseId,
      updatedAt: "2026-01-01T00:00:00.000Z" as StoredMedia["updatedAt"],
      updatedBy: "u-test" as unknown as DatabaseId,
    };

    await expect(createBulkArchive([escaped], ARCHIVE_OUT_DIR)).rejects.toThrow(
      /No valid files to archive/,
    );
  });

  it("awaits validateEgressUrl in CloudinaryStorageAdapter.download and blocks SSRF", async () => {
    mockValidateEgressUrl.mockRejectedValueOnce(new Error("SSRF blocked: private IP"));
    const cloudinary = new CloudinaryStorageAdapter({
      storageType: "cloudinary",
      cloudinaryCloudName: "demo",
      publicUrl: "https://res.cloudinary.com/demo/image/upload",
      mediaFolder: "mediaFolder",
    });

    await expect(cloudinary.download("tenant/hash/original/pic.jpg")).rejects.toThrow();
    expect(mockValidateEgressUrl).toHaveBeenCalledTimes(1);
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });
});
