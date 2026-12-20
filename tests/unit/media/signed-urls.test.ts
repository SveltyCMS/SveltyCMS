/**
 * @file tests/unit/media/signed-urls.test.ts
 * @description Unit tests for HMAC-SHA256 signed media URL generation and validation.
 *
 * Features:
 * - Sign/verify round-trip and tamper rejection
 * - Expiration rejection (SIGNATURE_EXPIRED)
 * - Fail-closed behavior when MEDIA_SIGNED_URL_SECRET is missing
 * - Cross-tenant replay rejection
 * - Pipe-delimiter injection sanitization on tenantId
 * - Invalid file path and invalid hex signature rejection
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetPrivateSettingSync, mockGetConfigStamp } = vi.hoisted(() => ({
  mockGetPrivateSettingSync: vi.fn<(key: string) => unknown>(),
  mockGetConfigStamp: vi.fn<() => number>(),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: mockGetPrivateSettingSync,
}));

vi.mock("@src/databases/config-state", () => ({
  getConfigStamp: mockGetConfigStamp,
}));

import { generateSignedMediaUrl, validateSignedMediaUrl } from "@src/utils/media/signed-urls";

let stamp = 0;

function setSecret(secret: string | undefined): void {
  stamp += 1;
  mockGetConfigStamp.mockReturnValue(stamp);
  mockGetPrivateSettingSync.mockImplementation((key: string) =>
    key === "MEDIA_SIGNED_URL_SECRET" ? secret : undefined,
  );
}

describe("signed media URLs", () => {
  const SECRET = "test-media-signing-secret-0123456789abcdef";
  const FILE_PATH = "tenant-a/hash1234/original/photo.jpg";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
    setSecret(SECRET);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("round-trips a valid HMAC-SHA256 signed URL", () => {
    const signed = generateSignedMediaUrl(FILE_PATH, "tenant-a", 60_000);
    expect(signed).toMatch(
      /^\/files\/tenant-a\/hash1234\/original\/photo\.jpg\?sig=[0-9a-f]{64}&exp=\d+$/,
    );

    const result = validateSignedMediaUrl(
      new URL(`http://localhost${signed}`),
      FILE_PATH,
      "tenant-a",
    );
    expect(result).toEqual({ valid: true });
  });

  it("rejects tampered signature, path, expiration, and non-hex sig", () => {
    const signed = generateSignedMediaUrl(FILE_PATH, "tenant-a", 60_000);
    const url = new URL(`http://localhost${signed}`);
    const sig = url.searchParams.get("sig") ?? "";

    const badSigUrl = new URL(url.toString());
    badSigUrl.searchParams.set("sig", `${sig.slice(0, -1)}${sig.endsWith("0") ? "1" : "0"}`);
    expect(validateSignedMediaUrl(badSigUrl, FILE_PATH, "tenant-a")).toEqual({
      valid: false,
      reason: "SIGNATURE_MISMATCH",
    });

    expect(validateSignedMediaUrl(url, "tenant-a/hash1234/original/other.jpg", "tenant-a")).toEqual(
      { valid: false, reason: "SIGNATURE_MISMATCH" },
    );

    const badExpUrl = new URL(url.toString());
    badExpUrl.searchParams.set("exp", String(Date.now() + 120_000));
    expect(validateSignedMediaUrl(badExpUrl, FILE_PATH, "tenant-a")).toEqual({
      valid: false,
      reason: "SIGNATURE_MISMATCH",
    });

    const nonHexUrl = new URL(url.toString());
    nonHexUrl.searchParams.set("sig", "zzzz");
    expect(validateSignedMediaUrl(nonHexUrl, FILE_PATH, "tenant-a")).toEqual({
      valid: false,
      reason: "SIGNATURE_MISMATCH",
    });
  });

  it("rejects expired signed URLs", () => {
    const signed = generateSignedMediaUrl(FILE_PATH, "tenant-a", 5_000);
    const url = new URL(`http://localhost${signed}`);

    vi.advanceTimersByTime(5_001);

    expect(validateSignedMediaUrl(url, FILE_PATH, "tenant-a")).toEqual({
      valid: false,
      reason: "SIGNATURE_EXPIRED",
    });
  });

  it("fails closed when MEDIA_SIGNED_URL_SECRET is missing", () => {
    const validSigned = generateSignedMediaUrl(FILE_PATH, "tenant-a", 60_000);
    const validUrl = new URL(`http://localhost${validSigned}`);

    setSecret(undefined);

    expect(generateSignedMediaUrl(FILE_PATH, "tenant-a", 60_000)).toBe("");
    expect(validateSignedMediaUrl(validUrl, FILE_PATH, "tenant-a")).toEqual({
      valid: false,
      reason: "SIGNED_URL_SECRET_MISSING",
    });
  });

  it("rejects cross-tenant replay", () => {
    const signedForA = generateSignedMediaUrl(FILE_PATH, "tenant-a", 60_000);
    const url = new URL(`http://localhost${signedForA}`);

    expect(validateSignedMediaUrl(url, FILE_PATH, "tenant-b")).toEqual({
      valid: false,
      reason: "SIGNATURE_MISMATCH",
    });
    expect(validateSignedMediaUrl(url, FILE_PATH, null)).toEqual({
      valid: false,
      reason: "SIGNATURE_MISMATCH",
    });
  });

  it("sanitizes pipe delimiters in tenantId to prevent payload injection", () => {
    const injectedTenant = "tenant-a|9999999999999";
    const signed = generateSignedMediaUrl(FILE_PATH, injectedTenant, 60_000);
    const url = new URL(`http://localhost${signed}`);

    expect(validateSignedMediaUrl(url, FILE_PATH, injectedTenant)).toEqual({ valid: true });
    // `|` is normalized to `_`, so the sanitized value produces the same signature.
    expect(validateSignedMediaUrl(url, FILE_PATH, "tenant-a_9999999999999")).toEqual({
      valid: true,
    });
    // Cannot forge an un-sanitized tenant prefix with a shifted expiration delimiter.
    expect(validateSignedMediaUrl(url, FILE_PATH, "tenant-a")).toEqual({
      valid: false,
      reason: "SIGNATURE_MISMATCH",
    });
  });

  it("rejects path traversal and absolute file paths", () => {
    expect(generateSignedMediaUrl("../secret.txt", "tenant-a")).toBe("");
    expect(generateSignedMediaUrl("/etc/passwd", "tenant-a")).toBe("");
    expect(
      validateSignedMediaUrl(
        new URL("http://localhost/files/x?sig=a&exp=9999999999999"),
        "../secret.txt",
      ),
    ).toEqual({
      valid: false,
      reason: "INVALID_FILE_PATH",
    });
  });
});
