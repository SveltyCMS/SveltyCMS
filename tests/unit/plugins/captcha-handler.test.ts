/**
 * @file tests/unit/plugins/captcha-handler.test.ts
 * @description Wiring tests: the public forms handler delegates to the optional
 * captcha gate and preserves the legacy honeypot path when it is unconfigured.
 *
 * ### Features:
 * - configured gate rejection surfaces as a 400 without persisting
 * - unconfigured/no-op gate keeps the normal 201 ingestion path
 * - the gate receives the tenant, parsed body, and client IP
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/plugins/captcha/captcha.server", () => ({
  enforceFormCaptcha: vi.fn(),
}));

import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import { AppError } from "@utils/error-handling";
import { enforceFormCaptcha } from "@src/plugins/captcha/captcha.server";
import { handleFormsRoutes } from "@src/routes/api/[...path]/handlers/forms";

const mockEnforce = vi.mocked(enforceFormCaptcha);
const TEST_TENANT = "tenant-a" as DatabaseId;

const CONTACT_SCHEMA = {
  _id: "contact",
  name: "contact",
  formEnabled: true,
  fields: [
    { db_fieldName: "name", name: "name", type: "string" },
    { db_fieldName: "email", name: "email", type: "string" },
    { db_fieldName: "message", name: "message", type: "string" },
  ],
};

function createEvent(body: Record<string, unknown>): RequestEvent {
  return {
    request: {
      method: "POST",
      headers: new Headers({ "content-type": "application/json", "user-agent": "vitest" }),
      json: async () => body,
      formData: async () => new FormData(),
    },
    url: new URL("http://localhost:5173/api/forms/contact"),
    locals: {},
    getClientAddress: () => "192.168.1.50",
  } as unknown as RequestEvent;
}

function createMockCms() {
  return {
    collections: {
      getSchema: vi.fn().mockResolvedValue(CONTACT_SCHEMA),
      find: vi.fn().mockResolvedValue({ success: true, data: [] }),
      create: vi.fn().mockResolvedValue({ success: true, data: { _id: "sub_1" } }),
    },
  } as unknown as import("@src/services/sdk").LocalCMS;
}

describe("forms handler captcha wiring", () => {
  beforeEach(() => {
    mockEnforce.mockReset();
  });

  it("rejects with 400 and does not persist when the captcha gate fails", async () => {
    const cms = createMockCms();
    mockEnforce.mockRejectedValue(
      new AppError("Captcha verification failed.", 400, "CAPTCHA_FAILED"),
    );

    await expect(
      handleFormsRoutes(createEvent({ name: "Bot", email: "bot@example.com" }), cms, TEST_TENANT, [
        "forms",
        "contact",
      ]),
    ).rejects.toMatchObject({ status: 400, code: "CAPTCHA_FAILED" });

    expect(
      (cms as unknown as { collections: { create: ReturnType<typeof vi.fn> } }).collections.create,
    ).not.toHaveBeenCalled();
  });

  it("preserves the normal ingestion path when the gate is unconfigured", async () => {
    const cms = createMockCms();
    mockEnforce.mockResolvedValue(undefined);

    const res = await handleFormsRoutes(
      createEvent({ name: "Jane", email: "jane@example.com", message: "Hi" }),
      cms,
      TEST_TENANT,
      ["forms", "contact"],
    );

    expect(res.status).toBe(201);
    expect(mockEnforce).toHaveBeenCalledWith({
      tenantId: TEST_TENANT,
      body: expect.objectContaining({ name: "Jane", email: "jane@example.com" }),
      remoteIp: "192.168.1.50",
    });
    expect(
      (cms as unknown as { collections: { create: ReturnType<typeof vi.fn> } }).collections.create,
    ).toHaveBeenCalledTimes(1);
  });

  it("still silently drops honeypot spam before the captcha gate runs", async () => {
    const cms = createMockCms();
    mockEnforce.mockResolvedValue(undefined);

    const res = await handleFormsRoutes(
      createEvent({ name: "Spam", _hp: "filled" }),
      cms,
      TEST_TENANT,
      ["forms", "contact"],
    );

    expect(res.status).toBe(200);
    expect(mockEnforce).not.toHaveBeenCalled();
    expect(
      (cms as unknown as { collections: { create: ReturnType<typeof vi.fn> } }).collections.create,
    ).not.toHaveBeenCalled();
  });
});
