/**
 * @file tests/unit/services/media-manipulation-fixture.ts
 * @description Shared media record fixture for the manipulation and editor-parity suites.
 *
 * Features:
 * - Builds the minimal media adapter record consumed by MediaService.manipulateMedia
 * - Keeps per-test overrides (id, path, metadata) explicit
 */

export function createMediaRecord(bufferSize: number, overrides: Record<string, unknown> = {}) {
  return {
    _id: "img-test",
    filename: "testthumb.png",
    path: "global/testthumb.png",
    mimeType: "image/png",
    size: bufferSize,
    hash: "abc123",
    url: "/files/global/testthumb.png",
    metadata: {},
    access: "public",
    ...overrides,
  };
}
