/**
 * @file tests/unit/hooks/handle-token-resolution-fast-path.test.ts
 * @description Verifies `handleTokenResolution` skips body reading and `JSON.parse`
 *   when no field-level access control (FLAC) policy applies, while still
 *   enforcing FLAC redaction and `{{token}}` resolution whenever required.
 *
 * Features:
 * - Non-admin point-read & write without FLAC return the original Response untouched
 * - Non-admin list read without FLAC and without `{{` skips `JSON.parse`
 * - Non-admin read with an active FLAC policy strips restricted fields and updates headers
 * - List read containing `{{token}}` resolves tokens even without a FLAC policy
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getAllowedFieldSet: vi.fn<(collection: string, role?: string) => Set<string> | null>(() => null),
  applyFieldPermissionsToBody: vi.fn((body: unknown) => body),
  processTokensInResponse: vi.fn(async (body: unknown) => body),
}));

vi.mock("@src/services/security/field-permission-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@src/services/security/field-permission-service")>();
  return {
    ...actual,
    getAllowedFieldSet: mocks.getAllowedFieldSet,
    applyFieldPermissionsToBody: mocks.applyFieldPermissionsToBody,
  };
});

vi.mock("@src/services/token/helper", () => ({
  processTokensInResponse: mocks.processTokensInResponse,
}));

import { handleTokenResolution } from "@src/hooks/handle-token-resolution";
import type { RequestEvent } from "@sveltejs/kit";

function makeEvent(
  pathname: string,
  opts: {
    method?: string;
    isAdmin?: boolean;
    role?: string;
    apiBody?: string;
  } = {},
): RequestEvent {
  const url = new URL(`http://127.0.0.1${pathname}`);
  return {
    url,
    request: new Request(url, { method: opts.method ?? "GET" }),
    locals: {
      isAdmin: opts.isAdmin ?? false,
      user: { _id: "u-editor", role: opts.role ?? "editor" },
      contentLanguage: "en",
      tenantId: null,
      roles: [],
      ...(opts.apiBody !== undefined ? { apiBody: opts.apiBody } : {}),
    },
  } as unknown as RequestEvent;
}

describe("handleTokenResolution FLAC fast path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAllowedFieldSet.mockReturnValue(null);
    mocks.applyFieldPermissionsToBody.mockImplementation((body: unknown) => body);
    mocks.processTokensInResponse.mockImplementation(async (body: unknown) => body);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the original Response without cloning or parsing on point reads when no FLAC policy exists", async () => {
    const payload = JSON.stringify({ success: true, data: { _id: "1", title: "Public" } });
    const response = new Response(payload, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const cloneSpy = vi.spyOn(response, "clone");
    const parseSpy = vi.spyOn(JSON, "parse");

    const event = makeEvent("/api/collections/posts/00000000-0000-7000-8000-000000000001");
    const result = await handleTokenResolution({
      event,
      resolve: async () => response,
    });

    expect(result).toBe(response);
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();
    expect(mocks.getAllowedFieldSet).toHaveBeenCalledWith("posts", "editor");
    expect(mocks.applyFieldPermissionsToBody).not.toHaveBeenCalled();
  });

  it("skips JSON.parse on non-admin list reads when no FLAC policy and no tokens exist", async () => {
    const payload = JSON.stringify({
      success: true,
      data: [{ _id: "1", title: "Plain article" }],
    });
    const response = new Response(payload, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const parseSpy = vi.spyOn(JSON, "parse");

    const event = makeEvent("/api/collections/posts", { apiBody: payload });
    const result = await handleTokenResolution({
      event,
      resolve: async () => response,
    });

    expect(result).toBe(response);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(mocks.applyFieldPermissionsToBody).not.toHaveBeenCalled();
    expect(mocks.processTokensInResponse).not.toHaveBeenCalled();
  });

  it("parses and redacts fields when a FLAC policy exists for the caller role", async () => {
    const raw = {
      success: true,
      data: { _id: "1", title: "Public", internal_notes: "secret" },
    };
    const redacted = {
      success: true,
      data: { _id: "1", title: "Public" },
    };
    mocks.getAllowedFieldSet.mockReturnValue(new Set(["_id", "title"]));
    mocks.applyFieldPermissionsToBody.mockReturnValue(redacted);

    const payload = JSON.stringify(raw);
    const response = new Response(payload, {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    const event = makeEvent("/api/collections/posts/00000000-0000-7000-8000-000000000001", {
      apiBody: payload,
    });
    const result = await handleTokenResolution({
      event,
      resolve: async () => response,
    });

    expect(result).not.toBe(response);
    expect(mocks.applyFieldPermissionsToBody).toHaveBeenCalledWith(raw, "posts", "editor", false);
    expect(await result.json()).toEqual(redacted);
    expect(event.locals.apiBody).toBe(JSON.stringify(redacted));
    expect(result.headers.get("X-Token-Resolved")).toBe("true");
  });

  it("still resolves {{tokens}} on list reads even when no FLAC policy exists", async () => {
    const raw = { success: true, data: [{ _id: "1", title: "Hello {{user.name}}" }] };
    const resolved = { success: true, data: [{ _id: "1", title: "Hello Alice" }] };
    mocks.processTokensInResponse.mockResolvedValue(resolved);

    const payload = JSON.stringify(raw);
    const response = new Response(payload, {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    const event = makeEvent("/api/collections/posts", { apiBody: payload });
    const result = await handleTokenResolution({
      event,
      resolve: async () => response,
    });

    expect(mocks.processTokensInResponse).toHaveBeenCalledTimes(1);
    expect(await result.json()).toEqual(resolved);
    expect(result.headers.get("X-Token-Resolved")).toBe("true");
  });
});
