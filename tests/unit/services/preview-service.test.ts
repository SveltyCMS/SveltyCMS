/**
 * @file tests/unit/services/preview-service.test.ts
 * @description Signed preview URL generation/validation edge cases: origin
 * normalization, missing secrets, malformed tokens, expiry, entry and
 * audience binding, and malformed payload handling.
 */

import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  privateSettings: new Map<string, string>(),
  publicSettings: new Map<string, string>(),
  setPrivate: vi.fn(),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => settings.privateSettings.get(key)),
  getPublicSettingSync: vi.fn((key: string) => settings.publicSettings.get(key)),
  setPrivateSetting: settings.setPrivate,
}));

import { previewService } from "@src/services/content/preview-service";

const SECRET = "preview-service-test-secret-0123456789abcdef";
const schema = { _id: "pages", name: "pages", livePreview: true, fields: [] } as never;
const entry = { _id: "entry-1", slug: "hello" } as never;

function signPayload(payload: unknown, secret: string = SECRET): string {
  const payloadJson = typeof payload === "string" ? payload : JSON.stringify(payload);
  const signature = crypto.createHmac("sha256", secret).update(payloadJson).digest("hex");
  return Buffer.from(`${payloadJson}.${signature}`).toString("base64url");
}

function decodePayload(url: string): Record<string, unknown> {
  const token = url.split("preview_token=")[1];
  expect(token).toBeTruthy();
  const decoded = Buffer.from(decodeURIComponent(token as string), "base64url").toString();
  const payloadJson = decoded.slice(0, decoded.lastIndexOf("."));
  return JSON.parse(payloadJson) as Record<string, unknown>;
}

function makeToken(overrides: Record<string, unknown> = {}): string {
  return signPayload({
    sub: "user-1",
    entryId: "entry-1",
    tenantId: "tenant-1",
    exp: Date.now() + 60_000,
    aud: "cms.example",
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  settings.privateSettings.clear();
  settings.publicSettings.clear();
  settings.privateSettings.set("PREVIEW_SECRET", SECRET);
});

describe("previewService.generatePreviewUrl origin handling", () => {
  it.each([
    ["blank", "   "],
    ["non-http", "ftp://cms.example"],
    ["malformed", "not a url"],
  ])("omits the parent origin for a %s request origin", (_label, requestOrigin) => {
    settings.publicSettings.set("PREVIEW_BASE_URL", "https://site.example");
    const url = previewService.generatePreviewUrl(
      schema,
      entry,
      "en",
      "tenant-1",
      "user-1",
      undefined,
      requestOrigin,
    );
    expect(url).toContain("preview_token=");
    expect(decodePayload(url).parentOrigin).toBeUndefined();
  });

  it("uses a normalized explicit requestOrigin as the parent origin", () => {
    const url = previewService.generatePreviewUrl(
      schema,
      entry,
      "en",
      "tenant-1",
      "user-1",
      undefined,
      "https://cms.example",
    );
    expect(decodePayload(url).parentOrigin).toBe("https://cms.example");
    expect(url).toContain("preview_token=");
  });

  it("fails closed without a preview secret", () => {
    settings.privateSettings.delete("PREVIEW_SECRET");
    expect(previewService.generatePreviewUrl(schema, entry, "en", "tenant-1", "user-1")).toBe("");
  });
});

describe("previewService.validateToken", () => {
  it("rejects every token when PREVIEW_SECRET is missing", () => {
    settings.privateSettings.delete("PREVIEW_SECRET");
    expect(previewService.validateToken(makeToken()).valid).toBe(false);
  });

  it("rejects tokens without a signature separator", () => {
    const token = Buffer.from("no-dot-here").toString("base64url");
    expect(previewService.validateToken(token).valid).toBe(false);
  });

  it("rejects a token signed with a different secret", () => {
    const token = signPayload(
      {
        sub: "user-1",
        entryId: "entry-1",
        tenantId: "tenant-1",
        exp: Date.now() + 60_000,
        aud: "cms.example",
      },
      "another-secret",
    );
    expect(previewService.validateToken(token).valid).toBe(false);
  });

  it("rejects an expired token", () => {
    const token = makeToken({ exp: Date.now() - 1_000 });
    expect(previewService.validateToken(token).valid).toBe(false);
  });

  it("rejects a token bound to another entry", () => {
    const token = makeToken({ entryId: "entry-1" });
    expect(previewService.validateToken(token, "entry-2").valid).toBe(false);
    expect(previewService.validateToken(token, "entry-1").valid).toBe(true);
  });

  it("rejects a token bound to another audience", () => {
    const token = makeToken({ aud: "cms.example" });
    expect(previewService.validateToken(token, undefined, "other.example").valid).toBe(false);
    expect(previewService.validateToken(token, undefined, "cms.example").valid).toBe(true);
  });

  it("returns invalid for a signed but malformed JSON payload", () => {
    const token = signPayload("not-json-at-all");
    expect(previewService.validateToken(token).valid).toBe(false);
  });

  it("returns the normalized parent origin and payload bindings for a valid token", () => {
    const token = makeToken({ parentOrigin: "  https://cms.example/editor?x=1  " });
    const result = previewService.validateToken(token, "entry-1", "cms.example");

    expect(result).toEqual({
      valid: true,
      userId: "user-1",
      tenantId: "tenant-1",
      entryId: "entry-1",
      parentOrigin: "https://cms.example",
    });
  });

  it("returns an empty parent origin for a token without one", () => {
    const result = previewService.validateToken(makeToken(), "entry-1", "cms.example");
    expect(result.valid).toBe(true);
    expect(result.parentOrigin).toBe("");
  });
});
