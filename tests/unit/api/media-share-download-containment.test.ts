/**
 * @file tests/unit/api/media-share-download-containment.test.ts
 * @description Share-link download containment and no-store password gate:
 * the resolved file must stay inside the media root after `realpath()`, missing
 * files map to 404, and password-protected links mark the unlock response as
 * private/no-store.
 *
 * Features:
 * - Wrong password returns `{ passwordRequired: true }` with `Cache-Control: private, no-store`
 * - A realpath target outside the media root is rejected with 400 BAD_REQUEST
 * - ENOENT maps to 404 NOT_FOUND; other filesystem failures propagate
 * - A contained file streams with attachment headers and a private no-store cache policy
 *
 * Boundaries mocked: node:fs/promises realpath/stat, node:fs createReadStream,
 * settings JWT secret, DB accessor.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/databases/db-interface";
import type { LocalCMS } from "@src/services/sdk";
import { hashShareToken } from "@src/utils/media/sharing";
import { hashSharePassword } from "@src/utils/media/share-link-hash.server";

const mocks = vi.hoisted(() => ({
  realpath: vi.fn(),
  stat: vi.fn(),
  createReadStream: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const mod = { ...actual, realpath: mocks.realpath, stat: mocks.stat };
  return { ...mod, default: mod };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const mod = { ...actual, createReadStream: mocks.createReadStream };
  return { ...mod, default: mod };
});

vi.mock("@src/databases/db", () => ({
  dbAdapter: {},
  getPrivateEnv: () => ({}),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => false,
  resetMultiTenantCache: () => {},
}));

vi.mock("@src/services/core/settings-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/core/settings-service")>();
  return {
    ...actual,
    getPrivateSettingSync: (key: string) =>
      key === "JWT_SECRET_KEY"
        ? "test-jwt-secret-key-for-media-share-tests"
        : actual.getPrivateSettingSync(key as never),
  };
});

import { handleMediaShareDownload } from "@src/routes/api/[...path]/handlers/media";

const RAW_TOKEN = "share-token-containment-123";
const TENANT = "global" as unknown as DatabaseId;

function makeShareEvent(headers: Record<string, string> = {}): RequestEvent {
  const url = new URL(`http://localhost/api/media/share?id=m-share-1&token=${RAW_TOKEN}`);
  const request = new Request(url, { method: "GET", headers });
  return {
    url,
    request,
    locals: { tenantId: "global" },
    cookies: { get: () => undefined, set: () => {}, delete: () => {} },
    getClientAddress: () => "127.0.0.1",
    setHeaders: () => {},
  } as unknown as RequestEvent;
}

function makeCms(linkOverrides: Record<string, unknown> = {}) {
  const sharedLinks = [
    {
      active: true,
      tokenHash: hashShareToken(RAW_TOKEN),
      downloadCount: 0,
      expiresAt: "2099-01-01T00:00:00.000Z",
      ...linkOverrides,
    },
  ];
  const findById = vi.fn().mockResolvedValue({
    success: true,
    data: {
      _id: "m-share-1",
      filename: "report.pdf",
      path: "global/abc/original/report.pdf",
      mimeType: "application/pdf",
      metadata: { sharedLinks },
    },
  });
  const patchMetadata = vi.fn().mockResolvedValue({ success: true });
  const cms = { media: { findById, patchMetadata } } as unknown as LocalCMS;
  return { cms, findById, patchMetadata };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.realpath.mockImplementation(async (filePath: string) => filePath);
  mocks.stat.mockResolvedValue({ size: 12 });
  mocks.createReadStream.mockImplementation(() => Readable.from([Buffer.from("hello world!")]));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("media share download containment", () => {
  it("marks the password-required unlock response private and no-store", async () => {
    const passwordHash = await hashSharePassword("correct-horse");
    const { cms } = makeCms({ passwordHash });

    const response = await handleMediaShareDownload(
      makeShareEvent({ "x-share-password": "wrong-password" }),
      cms,
      TENANT,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: true, data: { passwordRequired: true } });
  });

  it("rejects a realpath target that escapes the media root", async () => {
    const { cms } = makeCms();
    mocks.realpath.mockImplementation(async (filePath: string) =>
      filePath.endsWith("report.pdf") ? "/etc/passwd" : filePath,
    );

    await expect(handleMediaShareDownload(makeShareEvent(), cms, TENANT)).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
    });
    expect(mocks.createReadStream).not.toHaveBeenCalled();
  });

  it("maps a missing media file to 404 NOT_FOUND", async () => {
    const { cms } = makeCms();
    mocks.realpath.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("report.pdf")) {
        const err = new Error("ENOENT: no such file") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return filePath;
    });

    await expect(handleMediaShareDownload(makeShareEvent(), cms, TENANT)).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });
  });

  it("propagates unexpected filesystem errors from realpath", async () => {
    const { cms } = makeCms();
    mocks.realpath.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("report.pdf")) throw new Error("EIO: disk failure");
      return filePath;
    });

    await expect(handleMediaShareDownload(makeShareEvent(), cms, TENANT)).rejects.toThrow(
      "EIO: disk failure",
    );
  });

  it("streams a contained file and increments the download counter", async () => {
    const { cms, patchMetadata } = makeCms();

    const response = await handleMediaShareDownload(makeShareEvent(), cms, TENANT);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-length")).toBe("12");
    expect(response.headers.get("content-disposition")).toContain("report.pdf");
    expect(mocks.createReadStream).toHaveBeenCalledWith(expect.stringContaining("report.pdf"));
    expect(await response.text()).toBe("hello world!");
    expect(patchMetadata).toHaveBeenCalledWith(
      "m-share-1",
      {
        sharedLinks: [expect.objectContaining({ downloadCount: 1, tokenHash: expect.any(String) })],
      },
      { tenantId: TENANT },
    );
  });
});
