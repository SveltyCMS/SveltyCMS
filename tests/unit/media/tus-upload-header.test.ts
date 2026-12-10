/**
 * @file tests/unit/media/tus-upload-header.test.ts
 * @description Verifies TUS chunked upload accepts X-Upload-Token header without URL query tokens.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/services/media/tus-upload.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/media/tus-upload.server")>();
  return {
    ...actual,
    getTusSession: vi.fn().mockResolvedValue({
      id: "00000000-0000-7000-8000-000000000001",
      offset: 0,
      size: 1024,
      finalized: false,
    }),
  };
});

import { handleMediaTus } from "@src/routes/api/[...path]/handlers/media/upload";
import { getTusSession } from "@src/services/media/tus-upload.server";

describe("handleMediaTus X-Upload-Token header", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads the upload token from x-upload-token header on HEAD", async () => {
    const req = new Request("http://localhost/api/media/tus/00000000-0000-7000-8000-000000000001", {
      method: "HEAD",
      headers: { "x-upload-token": "signed-token-abc" },
    });
    const event = {
      request: req,
      url: new URL(req.url),
      locals: { permissions: ["media:write"] },
    } as never;

    const res = await handleMediaTus(
      event,
      {} as never,
      "global" as never,
      { _id: "u1", role: "admin", permissions: ["media:write"] } as never,
      ["media", "tus", "00000000-0000-7000-8000-000000000001"],
    );

    expect(res.status).toBe(200);
    expect(getTusSession).toHaveBeenCalledWith(
      "00000000-0000-7000-8000-000000000001",
      "signed-token-abc",
      "global",
      "u1",
    );
  });
});
