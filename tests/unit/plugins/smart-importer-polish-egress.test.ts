/**
 * @file tests/unit/plugins/smart-importer-polish-egress.test.ts
 * @description S3 mirroring path in smart-importer polish through the egress guard.
 *
 * Features:
 * - validates the S3/MinIO target with allowHttp + allowPrivate before upload
 * - uploads bytes with a single PUT through safeFetch and returns the target URL
 * - reports a failed upload without claiming a mirrored path
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  validateEgressUrl: vi.fn(),
  safeFetch: vi.fn(),
  resolveRemoteAssetMime: vi.fn(() => "image/png"),
}));

vi.mock("@src/utils/egress-guard", () => ({
  validateEgressUrl: h.validateEgressUrl,
  safeFetch: h.safeFetch,
}));

vi.mock("@src/utils/media/slim-sniffer.server", () => ({
  resolveRemoteAssetMime: h.resolveRemoteAssetMime,
}));

vi.mock("@utils/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
  },
}));

import { downloadMediaWithRateLimit } from "@plugins/smart-importer/polish";

const ASSET = {
  originalId: "asset-1",
  externalUrl: "https://source.example.com/hero.png",
};

const CONFIG = {
  maxConcurrent: 1,
  requestsPerSecond: 100,
  retryAttempts: 1,
  retryDelayMs: 1,
  timeoutMs: 1000,
  s3Endpoint: "http://minio.local:9000",
  s3Bucket: "media",
  resumeBroken: false,
};

const DOWNLOAD_RESULT = {
  success: true,
  status: 200,
  body: "",
  bodyBytes: new Uint8Array([1, 2, 3]),
  headers: { "content-type": "image/png" },
};

describe("smart-importer polish S3 upload egress guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.validateEgressUrl.mockImplementation(async (url: string) => new URL(url));
  });

  it("validates the target and uploads the asset through safeFetch", async () => {
    h.safeFetch
      .mockResolvedValueOnce(DOWNLOAD_RESULT)
      .mockResolvedValueOnce({ success: true, status: 200, body: "", headers: {} });

    const results = await downloadMediaWithRateLimit([ASSET] as never, { ...CONFIG });

    const targetUrl = "http://minio.local:9000/media/migrated/asset-1/hero.png";
    expect(results.get("asset-1")).toBe(targetUrl);

    const expectedDownloadHttp = process.env.NODE_ENV === "development";
    expect(h.validateEgressUrl).toHaveBeenNthCalledWith(1, ASSET.externalUrl, {
      allowHttp: expectedDownloadHttp,
    });
    expect(h.validateEgressUrl).toHaveBeenNthCalledWith(2, targetUrl, {
      allowHttp: true,
      allowPrivate: true,
    });

    expect(h.safeFetch).toHaveBeenCalledTimes(2);
    const [uploadUrl, uploadInit] = h.safeFetch.mock.calls[1] as [
      string,
      RequestInit & Record<string, unknown>,
    ];
    expect(uploadUrl).toBe(targetUrl);
    expect(uploadInit).toMatchObject({
      method: "PUT",
      allowHttp: true,
      allowPrivate: true,
      maxRedirects: 0,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": "3",
      },
    });
    expect(uploadInit.body).toBeInstanceOf(Uint8Array);
  });

  it("throws on an unsuccessful upload and reports no mirrored path", async () => {
    h.safeFetch.mockResolvedValueOnce(DOWNLOAD_RESULT).mockResolvedValueOnce({
      success: false,
      status: 403,
      error: "denied",
      headers: {},
    });

    const results = await downloadMediaWithRateLimit([ASSET] as never, { ...CONFIG });

    expect(h.safeFetch).toHaveBeenCalledTimes(2);
    expect(results.size).toBe(0);
  });
});
