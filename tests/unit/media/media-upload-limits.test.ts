/**
 * @file tests/unit/media/media-upload-limits.test.ts
 * @description Pins the shared media upload ceiling (MEDIA-01): the advertised
 * 50 MB, the browser's TUS eligibility, and the server's TUS session cap must
 * all come from one constant so the uploader cannot promise more than the API
 * accepts.
 */

import { describe, expect, it } from "vitest";
import {
  MEDIA_MAX_UPLOAD_BYTES,
  TUS_UPLOAD_THRESHOLD_BYTES,
} from "@utils/media/media-upload-limits";
import {
  TUS_CHUNK_SIZE,
  TUS_CLIENT_MAX_BYTES,
  shouldUseTusUpload,
} from "@utils/media/tus-upload-client";
import { TUS_MAX_BYTES } from "@src/services/media/tus-upload.server";

const MB = 1024 * 1024;

function fileOfSize(size: number): File {
  return { size } as File;
}

describe("media upload limits (MEDIA-01)", () => {
  it("keeps the advertised 50 MB ceiling", () => {
    expect(MEDIA_MAX_UPLOAD_BYTES).toBe(50 * MB);
  });

  it("uses the same ceiling on the client and the TUS server", () => {
    expect(TUS_CLIENT_MAX_BYTES).toBe(MEDIA_MAX_UPLOAD_BYTES);
    expect(TUS_MAX_BYTES).toBe(MEDIA_MAX_UPLOAD_BYTES);
  });

  it("routes files from the TUS threshold up to the ceiling through resumable upload", () => {
    expect(shouldUseTusUpload(fileOfSize(TUS_UPLOAD_THRESHOLD_BYTES - 1))).toBe(false);
    expect(shouldUseTusUpload(fileOfSize(TUS_UPLOAD_THRESHOLD_BYTES))).toBe(true);
    expect(shouldUseTusUpload(fileOfSize(8 * MB))).toBe(true);
    expect(shouldUseTusUpload(fileOfSize(MEDIA_MAX_UPLOAD_BYTES))).toBe(true);
    expect(shouldUseTusUpload(fileOfSize(MEDIA_MAX_UPLOAD_BYTES + 1))).toBe(false);
  });

  it("keeps each TUS chunk under the generic API body cap", () => {
    expect(TUS_CHUNK_SIZE).toBeLessThan(TUS_UPLOAD_THRESHOLD_BYTES);
  });
});
