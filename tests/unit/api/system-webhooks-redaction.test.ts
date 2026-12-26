/**
 * @file tests/unit/api/system-webhooks-redaction.test.ts
 * @description Webhook API responses must never expose the HMAC secret or raw
 * sensitive headers: list, create, update, and single-webhook GET all pass
 * through `redactWebhook`.
 *
 * Features:
 * - GET list redacts each webhook
 * - POST create and PATCH update return the redacted saved webhook
 * - GET by id redacts the matched webhook and preserves safe headers
 *
 * Boundaries mocked: webhook service storage (pure redaction helpers real).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockRequestEvent } from "../utils/mock-event";

const mocks = vi.hoisted(() => ({
  getWebhooks: vi.fn(),
  saveWebhook: vi.fn(),
  deleteWebhook: vi.fn(),
  testWebhook: vi.fn(),
  getTenantLogs: vi.fn(),
  retryDelivery: vi.fn(),
}));

vi.mock("@src/services/background/webhook-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/services/background/webhook-service")>();
  return {
    ...actual,
    webhookService: {
      getWebhooks: mocks.getWebhooks,
      saveWebhook: mocks.saveWebhook,
      deleteWebhook: mocks.deleteWebhook,
      testWebhook: mocks.testWebhook,
      getTenantLogs: mocks.getTenantLogs,
      retryDelivery: mocks.retryDelivery,
    },
  };
});

import { handleWebhookRoutes } from "@src/routes/api/[...path]/handlers/system/system-webhooks";

const TENANT = "t1" as never;
const ADMIN = { _id: "admin-1", email: "admin@example.com", role: "admin", isAdmin: true };
const HOOK = {
  id: "wh-1",
  name: "Deploy",
  url: "https://hooks.example.com/deploy",
  events: ["entry:publish"],
  active: true,
  tenantId: "t1",
  secret: "super-secret-hmac",
  headers: {
    Authorization: "Bearer top-secret",
    "X-API-Key": "key-123",
    "Content-Type": "application/json",
  },
};

function webhookEvent(
  method: string,
  path: string,
  body?: Record<string, unknown>,
): ReturnType<typeof createMockRequestEvent> {
  return createMockRequestEvent({
    method,
    path,
    ...(body !== undefined ? { body } : {}),
    user: ADMIN,
    tenantId: "t1",
  });
}

/** Invoke the handler and fail loudly when a path returns no response. */
async function invokeWebhookRoute(
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const response = await handleWebhookRoutes(
    webhookEvent(method, path, body),
    {} as never,
    TENANT,
    path.split("/"),
  );
  if (!response) throw new Error("Webhook handler returned no response");
  return response;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getWebhooks.mockResolvedValue([HOOK]);
  mocks.saveWebhook.mockResolvedValue(HOOK);
});

describe("webhook response redaction", () => {
  it("redacts every webhook in the GET list", async () => {
    const response = await invokeWebhookRoute("GET", "webhooks");

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      success: boolean;
      data: Array<Record<string, unknown>>;
    };
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: "wh-1",
      hasSecret: true,
      headers: {
        Authorization: "[REDACTED]",
        "X-API-Key": "[REDACTED]",
        "Content-Type": "application/json",
      },
    });
    expect(body.data[0]).not.toHaveProperty("secret");
  });

  it("redacts the webhook returned from POST create", async () => {
    const payload = {
      url: "https://hooks.example.com/deploy",
      events: ["entry:publish"],
      secret: "created-secret",
      headers: { Authorization: "Bearer created-token" },
    };
    const response = await invokeWebhookRoute("POST", "webhooks", payload);

    expect(response.status).toBe(201);
    expect(mocks.saveWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ url: payload.url, events: payload.events }),
      "t1",
    );
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({ id: "wh-1", hasSecret: true });
    expect(body.data).not.toHaveProperty("secret");
    expect(body.data.headers).toEqual({
      Authorization: "[REDACTED]",
      "X-API-Key": "[REDACTED]",
      "Content-Type": "application/json",
    });
  });

  it("redacts the webhook returned from PATCH update", async () => {
    const response = await invokeWebhookRoute("PATCH", "webhooks/wh-1", { name: "Updated" });

    expect(response.status).toBe(200);
    expect(mocks.saveWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ id: "wh-1", name: "Updated" }),
      "t1",
    );
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({ id: "wh-1", hasSecret: true });
    expect(body.data).not.toHaveProperty("secret");
    expect((body.data.headers as Record<string, string>).Authorization).toBe("[REDACTED]");
  });

  it("redacts a single webhook returned from GET by id", async () => {
    const response = await invokeWebhookRoute("GET", "webhooks/wh-1");

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({
      id: "wh-1",
      name: "Deploy",
      hasSecret: true,
      headers: {
        Authorization: "[REDACTED]",
        "X-API-Key": "[REDACTED]",
        "Content-Type": "application/json",
      },
    });
    expect(body.data).not.toHaveProperty("secret");
  });
});
