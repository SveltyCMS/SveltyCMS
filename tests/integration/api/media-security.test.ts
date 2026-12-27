/**
 * @file tests/integration/api/media-security.test.ts
 * @description Integration tests for Media & DAM security against the real
 * preview server, dispatcher authorization pipeline, and local filesystem storage.
 *
 * Features:
 * - Guest (`media:read` only) RBAC checks over real session cookies (no `x-test-secret` bypass)
 * - HTTP SVG `<script>` upload sanitization verification through `/files/...`
 * - Path traversal guards on `/files/...` and `/api/media/exists`
 * - Partial TUS upload abort cleanup and rejected spoofed-MIME upload orphan checks
 */

import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authGet,
  authJson,
  cleanupTestDatabase,
  getApiBaseUrl,
  loginAs,
  prepareAuthenticatedContext,
  safeFetch,
  testingAction,
  waitForServer,
} from "../helpers/server";

const API_BASE_URL = getApiBaseUrl();
const STAMP = Date.now().toString(36).slice(-6);

// Minimal valid 1x1 PNG image (68 bytes).
const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const MALICIOUS_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><circle r="5"/></svg>';

const GUEST_USER = {
  email: "media-guest@example.com",
  password: "GuestPass123!",
  username: "media-guest",
  role: "guest" as const,
};

interface MediaRecord {
  _id?: string;
  id?: string;
  filename?: string;
  originalFilename?: string;
  path?: string;
  url?: string;
}

interface UploadEntry {
  fileName: string;
  success: boolean;
  data?: MediaRecord;
  message?: string;
  code?: string;
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
  exists?: boolean;
}

function encodeTusMetadata(fields: Record<string, string>): string {
  return Object.entries(fields)
    .filter(([, value]) => value.length > 0)
    .map(([key, value]) => `${key} ${Buffer.from(value, "utf8").toString("base64")}`)
    .join(",");
}

function toFileUrl(record: MediaRecord): string {
  if (record.url && /^https?:\/\//.test(record.url)) return record.url;
  if (record.url && record.url.startsWith("/")) return `${API_BASE_URL}${record.url}`;
  const rel = (record.path ?? "").replace(/^\/+/, "");
  return `${API_BASE_URL}/files/${rel}`;
}

function extractItems(body: unknown): MediaRecord[] {
  if (!body || typeof body !== "object") return [];
  const data = (body as { data?: unknown }).data;
  if (Array.isArray(data)) return data as MediaRecord[];
  if (data && typeof data === "object" && Array.isArray((data as { data?: unknown }).data)) {
    return (data as { data: MediaRecord[] }).data;
  }
  return [];
}

async function listFreshMedia(cookie: string): Promise<MediaRecord[]> {
  const { status, body } = await authGet("/api/media/list?nocache=true", cookie, {
    skipTestSecret: true,
  });
  expect(status, JSON.stringify(body)).toBe(200);
  return extractItems(body);
}

let adminCookie = "";
let guestCookie = "";
let adminMediaId = "";
const createdMediaIds: string[] = [];

beforeAll(async () => {
  await waitForServer();
  adminCookie = await prepareAuthenticatedContext();
  expect(adminCookie.length).toBeGreaterThan(0);

  await testingAction("seed", {
    email: GUEST_USER.email,
    password: GUEST_USER.password,
    username: GUEST_USER.username,
    role: GUEST_USER.role,
  });

  const guest = await loginAs(GUEST_USER.email, GUEST_USER.password);
  expect(guest.status, "guest login").toBe(200);
  expect(guest.cookie, "guest session cookie").not.toBe("");
  guestCookie = guest.cookie;

  // Admin positive control: upload a real PNG for share/delete RBAC probes.
  const form = new FormData();
  form.append(
    "files",
    new Blob([new Uint8Array(VALID_PNG)], { type: "image/png" }),
    `rbac-seed-${STAMP}.png`,
  );
  const upload = await safeFetch(`${API_BASE_URL}/api/media/upload`, {
    method: "POST",
    headers: { Cookie: adminCookie, Origin: API_BASE_URL },
    skipTestSecret: true,
    body: form,
  });
  expect(upload.status).toBe(200);
  const payload = (await upload.json()) as ApiEnvelope<UploadEntry[]>;
  expect(payload.success).toBe(true);
  const entry = payload.data?.[0];
  expect(entry?.success, JSON.stringify(entry)).toBe(true);
  adminMediaId = String(entry?.data?._id ?? entry?.data?.id ?? "");
  expect(adminMediaId).not.toBe("");
  createdMediaIds.push(adminMediaId);
}, 180_000);

afterAll(async () => {
  for (const id of createdMediaIds) {
    try {
      await safeFetch(`${API_BASE_URL}/api/media/${id}`, {
        method: "DELETE",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        skipTestSecret: true,
      });
    } catch {
      // catch-allow: best-effort cleanup before full DB reset
    }
  }
  await cleanupTestDatabase();
});

describe("Media & DAM Security (integration, real auth pipeline)", () => {
  describe("RBAC (guest with media:read only)", () => {
    it("allows guest to list media (positive control)", async () => {
      const { status, body } = await authGet("/api/media/list?nocache=true", guestCookie, {
        skipTestSecret: true,
      });
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body?.success).toBe(true);
    });

    it("denies guest POST /api/media/upload with 403", async () => {
      const form = new FormData();
      form.append(
        "files",
        new Blob([new Uint8Array(VALID_PNG)], { type: "image/png" }),
        `guest-denied-${STAMP}.png`,
      );
      const res = await safeFetch(`${API_BASE_URL}/api/media/upload`, {
        method: "POST",
        headers: { Cookie: guestCookie, Origin: API_BASE_URL },
        skipTestSecret: true,
        body: form,
      });
      expect(res.status).toBe(403);
    });

    it("denies guest POST /api/media/process (processType=save) with 403", async () => {
      const form = new FormData();
      form.append("processType", "save");
      form.append(
        "files",
        new Blob([new Uint8Array(VALID_PNG)], { type: "image/png" }),
        `guest-process-denied-${STAMP}.png`,
      );
      const res = await safeFetch(`${API_BASE_URL}/api/media/process`, {
        method: "POST",
        headers: { Cookie: guestCookie, Origin: API_BASE_URL },
        skipTestSecret: true,
        body: form,
      });
      expect(res.status).toBe(403);
    });

    it("denies guest POST /api/media/share/:id with 403", async () => {
      const res = await authJson("POST", `/api/media/share/${adminMediaId}`, guestCookie, {
        expiryHours: 24,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
    });

    it("denies guest DELETE /api/media/:id and DELETE /api/media/delete with 403", async () => {
      const byId = await safeFetch(`${API_BASE_URL}/api/media/${adminMediaId}`, {
        method: "DELETE",
        headers: { Cookie: guestCookie, Origin: API_BASE_URL },
        skipTestSecret: true,
      });
      expect(byId.status).toBe(403);

      const byBody = await authJson("DELETE", "/api/media/delete", guestCookie, {
        id: adminMediaId,
      });
      expect(byBody.status, JSON.stringify(byBody.body)).toBe(403);

      // Confirm the admin-owned record survived both denied deletes.
      const stillThere = await authGet(`/api/media/${adminMediaId}`, adminCookie, {
        skipTestSecret: true,
      });
      expect(stillThere.status).toBe(200);
    });
  });

  describe("SVG upload sanitization", () => {
    it("strips <script> tags and serves sanitized SVG with strict headers", async () => {
      const form = new FormData();
      form.append("processType", "save");
      form.append(
        "files",
        new Blob([MALICIOUS_SVG], { type: "image/svg+xml" }),
        `xss-probe-${STAMP}.svg`,
      );
      const upload = await safeFetch(`${API_BASE_URL}/api/media/process`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        skipTestSecret: true,
        body: form,
      });
      expect(upload.status).toBe(200);

      const payload = (await upload.json()) as ApiEnvelope<UploadEntry[]>;
      expect(payload.success).toBe(true);
      const entry = payload.data?.[0];
      expect(entry?.success, JSON.stringify(entry)).toBe(true);

      const svgRecord = entry?.data;
      const svgId = String(svgRecord?._id ?? svgRecord?.id ?? "");
      if (svgId) createdMediaIds.push(svgId);
      expect(svgRecord?.path || svgRecord?.url).toBeTruthy();

      const fileRes = await safeFetch(toFileUrl(svgRecord!), { skipTestSecret: true });
      expect(fileRes.status).toBe(200);
      expect(fileRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(fileRes.headers.get("content-security-policy") ?? "").toContain("script-src 'none'");

      const bodyText = await fileRes.text();
      expect(bodyText.toLowerCase()).not.toContain("<script");
      expect(bodyText).not.toContain("alert(1)");
      expect(bodyText).toContain("<circle");
    });
  });

  describe("Path traversal guards", () => {
    function rawHttpGet(pathWithTraversal: string): Promise<{ status: number; body: string }> {
      return new Promise((resolve, reject) => {
        const parsed = new URL(API_BASE_URL);
        const req = http.request(
          {
            hostname: parsed.hostname,
            port: parsed.port || 80,
            path: pathWithTraversal,
            method: "GET",
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf-8"),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      });
    }

    it.each([
      { path: "/files/../../package.json", allowedStatuses: [302, 400, 403, 404] },
      { path: "/files/%2e%2e/%2e%2e/package.json", allowedStatuses: [302, 400, 403, 404] },
      {
        path: "/files/global/%2e%2e/%2e%2e/%2e%2e/config/private.test.ts",
        allowedStatuses: [302, 400, 403, 404],
      },
      {
        path: "/files/global/../../../config/private.test.ts",
        allowedStatuses: [302, 400, 403, 404],
      },
    ])(
      "blocks traversal request $path without leaking secrets",
      async ({ path, allowedStatuses }) => {
        const res = await rawHttpGet(path);
        expect(allowedStatuses).toContain(res.status);
        expect(res.status).not.toBe(200);
        expect(res.body).not.toContain("create-sveltycms");
        expect(res.body).not.toContain("JWT_SECRET_KEY");
      },
    );

    it.each(["../../package.json", "/etc/passwd"])(
      "never reports exists:true for GET /api/media/exists?url=%s",
      async (probeUrl) => {
        const res = await authGet(
          `/api/media/exists?url=${encodeURIComponent(probeUrl)}`,
          adminCookie,
          { skipTestSecret: true },
        );
        expect(res.status).toBe(200);
        expect(res.body?.exists).toBe(false);
      },
    );
  });

  describe("Partial & rejected upload cleanup", () => {
    it("deletes an aborted partial TUS upload and persists no media row", async () => {
      const filename = `tus-abort-${STAMP}.png`;
      const create = await safeFetch(`${API_BASE_URL}/api/media/tus`, {
        method: "POST",
        headers: {
          Cookie: adminCookie,
          Origin: API_BASE_URL,
          "Tus-Resumable": "1.0.0",
          "Upload-Length": String(VALID_PNG.length),
          "Upload-Metadata": encodeTusMetadata({
            filename,
            filetype: "image/png",
            folder: "global",
          }),
        },
        skipTestSecret: true,
      });
      expect(create.status).toBe(201);
      const location = create.headers.get("location");
      const uploadToken = create.headers.get("x-upload-token");
      expect(location).toContain("/api/media/tus/");
      expect(uploadToken).toBeTruthy();

      const partialLen = Math.floor(VALID_PNG.length / 2);
      const patch = await safeFetch(`${API_BASE_URL}${location}`, {
        method: "PATCH",
        headers: {
          Cookie: adminCookie,
          Origin: API_BASE_URL,
          "Tus-Resumable": "1.0.0",
          "Upload-Offset": "0",
          "Content-Type": "application/offset+octet-stream",
          "X-Upload-Token": uploadToken!,
        },
        skipTestSecret: true,
        body: new Uint8Array(VALID_PNG.subarray(0, partialLen)),
      });
      expect(patch.status).toBe(204);
      expect(Number(patch.headers.get("upload-offset"))).toBe(partialLen);

      const abort = await safeFetch(`${API_BASE_URL}${location}`, {
        method: "DELETE",
        headers: {
          Cookie: adminCookie,
          Origin: API_BASE_URL,
          "Tus-Resumable": "1.0.0",
          "X-Upload-Token": uploadToken!,
        },
        skipTestSecret: true,
      });
      expect(abort.status).toBe(204);

      const head = await safeFetch(`${API_BASE_URL}${location}`, {
        method: "HEAD",
        headers: {
          Cookie: adminCookie,
          Origin: API_BASE_URL,
          "Tus-Resumable": "1.0.0",
          "X-Upload-Token": uploadToken!,
        },
        skipTestSecret: true,
      });
      expect(head.status).toBe(404);

      const mediaItems = await listFreshMedia(adminCookie);
      const orphaned = mediaItems.find(
        (item) => item.filename === filename || item.originalFilename === filename,
      );
      expect(orphaned).toBeUndefined();
    });

    it("rejects a spoofed-MIME multipart upload without persisting an orphan record", async () => {
      const filename = `spoofed-${STAMP}.png`;
      const htmlPayload = "<!DOCTYPE html><html><script>alert(1)</script></html>";
      const form = new FormData();
      form.append("files", new Blob([htmlPayload], { type: "image/png" }), filename);

      const res = await safeFetch(`${API_BASE_URL}/api/media/upload`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: API_BASE_URL },
        skipTestSecret: true,
        body: form,
      });
      expect(res.status).toBe(200);
      const payload = (await res.json()) as ApiEnvelope<UploadEntry[]>;
      const entry = payload.data?.[0];
      expect(entry?.success).toBe(false);
      expect(String(entry?.message ?? "")).toMatch(/mismatch|mime|type/i);

      const mediaItems = await listFreshMedia(adminCookie);
      const orphaned = mediaItems.find(
        (item) => item.filename === filename || item.originalFilename === filename,
      );
      expect(orphaned).toBeUndefined();
    });
  });
});
