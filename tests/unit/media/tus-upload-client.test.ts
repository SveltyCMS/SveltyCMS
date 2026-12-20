/**
 * @file tests/unit/media/tus-upload-client.test.ts
 * @description Verifies HTTP status preservation on non-JSON TUS upload errors
 * and fail-fast skipping of retries on permanent 4xx responses.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { TUS_UPLOAD_THRESHOLD_BYTES, uploadFileViaTus } from "@utils/media/tus-upload-client";

function makeEligibleFile(name = "video.bin"): File {
  return new File([new Uint8Array(TUS_UPLOAD_THRESHOLD_BYTES)], name, {
    type: "application/octet-stream",
    lastModified: 1_700_000_000_000,
  });
}

describe("tus-upload-client HTTP status preservation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("preserves HTTP status on non-JSON error when creating a TUS session", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
    );

    const result = await uploadFileViaTus(makeEligibleFile("start-502.bin"));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(result.message).toBeTruthy();
  });

  it("does not retry permanent 4xx chunk failures and preserves HTTP status", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(null, {
          status: 201,
          headers: {
            Location: "/api/media/tus/session-1",
            "X-Upload-Token": "tok-1",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response("Forbidden", {
          status: 403,
          headers: { "Content-Type": "text/plain" },
        }),
      );

    const result = await uploadFileViaTus(makeEligibleFile("chunk-403.bin"));

    // 1 POST to create + 1 PATCH (no retry loop on 403)
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(false);
    expect(result.status).toBe(403);
  });
});
