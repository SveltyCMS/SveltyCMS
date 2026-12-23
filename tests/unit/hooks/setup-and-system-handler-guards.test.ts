/**
 * @file tests/unit/hooks/setup-and-system-handler-guards.test.ts
 * @description Real handler-level defense-in-depth guards (setup completion gate and
 * system-handler admin mutation checks) re-homed from the deleted simulation suite.
 *
 * Features:
 * - Post-install setup gate blocks complete/seed-db/test-db with 403 SETUP_ALREADY_COMPLETE
 * - Reinitialize requires a real admin session (synthetic system user and anonymous callers are rejected)
 * - Incomplete setup reaches the action handler (validation error, not a setup-complete 403)
 * - Status probe and unknown actions are not misclassified as mutating setup actions
 * - Settings, system management, and automation handlers enforce admin access on mutations
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import { createMockEvent } from "./hooks-fixtures";

const setupMock = vi.hoisted(() => ({
  complete: true,
  isSetupComplete: vi.fn(() => setupMock.complete),
  isSetupCompleteAsync: vi.fn(async () => setupMock.complete),
}));

vi.mock("@src/utils/server/setup-check", () => ({
  isSetupComplete: setupMock.isSetupComplete,
  isSetupCompleteAsync: setupMock.isSetupCompleteAsync,
  invalidateSetupCache: vi.fn(),
  SetupState: {
    COMPLETE: "COMPLETE",
    IDLE: "IDLE",
    SETUP: "SETUP",
    MAINTENANCE: "MAINTENANCE",
    FAILED: "FAILED",
    MISSING_CONFIG: "MISSING_CONFIG",
    MISSING_ADMIN: "MISSING_ADMIN",
  },
}));

vi.mock("@utils/test-bypass.server", () => ({
  constantTimeCompare: (a: string, b: string) => a === b,
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { log: vi.fn(async () => undefined) },
  AuditEventType: { SETTINGS_UPDATED: "settings_updated" },
}));

import { handleSetupRoutes } from "@src/routes/api/[...path]/handlers/setup";
import { handleSettingsRoutes } from "@src/routes/api/[...path]/handlers/system/system-settings";
import { handleSystemMgmtRoutes } from "@src/routes/api/[...path]/handlers/system/system-mgmt";
import { handleAutomationRoutes } from "@src/routes/api/[...path]/handlers/system/system-workflows";
import type { LocalCMS } from "@src/services/sdk";

const ADMIN = {
  _id: "admin-1",
  email: "admin@example.com",
  role: "admin",
  isAdmin: true,
};
const EDITOR = {
  _id: "editor-1",
  email: "editor@example.com",
  role: "editor",
  isAdmin: false,
};
const AUTHOR = {
  _id: "author-1",
  email: "author@example.com",
  role: "author",
  isAdmin: false,
};
const SYNTHETIC_SYSTEM_USER = {
  _id: "system",
  email: "system@sveltycms",
  role: "admin",
  isAdmin: true,
};

function apiEvent(
  pathname: string,
  options: {
    method?: string;
    user?: Record<string, unknown> | null;
    body?: string;
  } = {},
): RequestEvent {
  const event = createMockEvent(pathname, {
    method: options.method ?? "GET",
    user: options.user === undefined ? ADMIN : options.user,
  });
  if (options.body === undefined) return event;
  return {
    ...event,
    request: new Request(event.url.toString(), {
      method: options.method ?? "POST",
      headers: { "content-type": "application/json" },
      body: options.body,
    }),
  } as RequestEvent;
}

const ORIGINAL_TEST_SECRET = process.env.TEST_API_SECRET;
const ORIGINAL_SETUP_TOKEN = process.env.SETUP_TOKEN;

beforeEach(() => {
  setupMock.complete = true;
  setupMock.isSetupComplete.mockClear();
  setupMock.isSetupCompleteAsync.mockClear();
  delete process.env.TEST_API_SECRET;
  delete process.env.SETUP_TOKEN;
});

afterEach(() => {
  if (ORIGINAL_TEST_SECRET === undefined) delete process.env.TEST_API_SECRET;
  else process.env.TEST_API_SECRET = ORIGINAL_TEST_SECRET;
  if (ORIGINAL_SETUP_TOKEN === undefined) delete process.env.SETUP_TOKEN;
  else process.env.SETUP_TOKEN = ORIGINAL_SETUP_TOKEN;
});

describe("setup route handler completion gate", () => {
  it.each(["complete", "seed-db", "test-db"])(
    "blocks %s once setup is complete with 403 SETUP_ALREADY_COMPLETE",
    async (action) => {
      const event = apiEvent(`/api/setup/${action}`, { method: "POST" });

      await expect(
        handleSetupRoutes(event, {} as LocalCMS, "global" as never, ["setup", action]),
      ).rejects.toMatchObject({ status: 403, code: "SETUP_ALREADY_COMPLETE" });
    },
  );

  it("blocks anonymous and synthetic system-user reinitialize after setup complete", async () => {
    const anonymous = apiEvent("/api/setup/reinitialize", { method: "POST", user: null });
    await expect(
      handleSetupRoutes(anonymous, {} as LocalCMS, "global" as never, ["setup", "reinitialize"]),
    ).rejects.toMatchObject({ status: 403, code: "SETUP_REINIT_FORBIDDEN" });

    const synthetic = apiEvent("/api/setup/reinitialize", {
      method: "POST",
      user: SYNTHETIC_SYSTEM_USER,
    });
    await expect(
      handleSetupRoutes(synthetic, {} as LocalCMS, "global" as never, ["setup", "reinitialize"]),
    ).rejects.toMatchObject({ status: 403, code: "SETUP_REINIT_FORBIDDEN" });
  });

  it("allows a real admin to reinitialize after setup complete", async () => {
    const cms = {
      system: { reinitialize: vi.fn(async () => ({ status: "reinitialized" })) },
    } as unknown as LocalCMS;
    const event = apiEvent("/api/setup/reinitialize", { method: "POST", user: ADMIN, body: "{}" });

    const response = await handleSetupRoutes(event, cms, "global" as never, [
      "setup",
      "reinitialize",
    ]);

    expect(response.status).toBe(200);
    expect(cms.system.reinitialize).toHaveBeenCalledWith(true);
  });

  it("does not gate the status probe or unknown actions as completed setup mutations", async () => {
    const statusEvent = apiEvent("/api/setup/status");
    const statusResponse = await handleSetupRoutes(statusEvent, {} as LocalCMS, "global" as never, [
      "setup",
      "status",
    ]);
    expect(statusResponse.status).toBe(200);
    expect(await statusResponse.json()).toMatchObject({ data: { status: "ready" } });

    setupMock.complete = false;
    const pendingResponse = await handleSetupRoutes(
      apiEvent("/api/setup/status"),
      {} as LocalCMS,
      "global" as never,
      ["setup", "status"],
    );
    expect(await pendingResponse.json()).toMatchObject({ data: { status: "pending" } });

    setupMock.complete = true;
    await expect(
      handleSetupRoutes(apiEvent("/api/setup/unknown-action"), {} as LocalCMS, "global" as never, [
        "setup",
        "unknown-action",
      ]),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("lets an incomplete setup reach the test-db validation instead of returning setup-complete", async () => {
    setupMock.complete = false;
    const event = apiEvent("/api/setup/test-db", { method: "POST", body: "{}" });

    await expect(
      handleSetupRoutes(event, {} as LocalCMS, "global" as never, ["setup", "test-db"]),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
  });
});

describe("system handler admin mutation checks", () => {
  it("allows admin settings mutations and rejects non-admin and unauthenticated callers", async () => {
    const adminEvent = apiEvent("/api/settings/import", { method: "POST", user: ADMIN });
    const adminRes = await handleSettingsRoutes(adminEvent, {} as LocalCMS, "t1" as never, [
      "settings",
      "import",
    ]);
    expect(adminRes?.status).toBe(200);

    const editorEvent = apiEvent("/api/settings/import", { method: "POST", user: EDITOR });
    await expect(
      handleSettingsRoutes(editorEvent, {} as LocalCMS, "t1" as never, ["settings", "import"]),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

    const anonymousEvent = apiEvent("/api/settings/import", { method: "POST", user: null });
    await expect(
      handleSettingsRoutes(anonymousEvent, {} as LocalCMS, "t1" as never, ["settings", "import"]),
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });

    const editorPutEvent = apiEvent("/api/settings/import", { method: "PUT", user: EDITOR });
    await expect(
      handleSettingsRoutes(editorPutEvent, {} as LocalCMS, "t1" as never, ["settings", "import"]),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  });

  it("keeps settings read-only routes available to authenticated non-admin readers", async () => {
    const getPublic = vi.fn(async () => ({ SITE_NAME: "Example" }));
    const cms = { system: { settings: { getPublic } } } as unknown as LocalCMS;
    const editorEvent = apiEvent("/api/settings/public", { method: "GET", user: EDITOR });

    const response = await handleSettingsRoutes(editorEvent, cms, "t1" as never, [
      "settings",
      "public",
    ]);

    expect(response?.status).toBe(200);
    expect(getPublic).toHaveBeenCalledTimes(1);
  });

  it("rejects non-admin and unauthenticated system management mutations, allows admin", async () => {
    const reinitialize = vi.fn(async () => ({ reinitialized: true }));
    const cms = { system: { reinitialize } } as unknown as LocalCMS;

    const editorEvent = apiEvent("/api/system/reinitialize", { method: "POST", user: EDITOR });
    await expect(
      handleSystemMgmtRoutes(editorEvent, cms, "t1" as never, ["system", "reinitialize"]),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

    const anonymousEvent = apiEvent("/api/system/reinitialize", {
      method: "POST",
      user: null,
    });
    await expect(
      handleSystemMgmtRoutes(anonymousEvent, cms, "t1" as never, ["system", "reinitialize"]),
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });

    const adminEvent = apiEvent("/api/system/reinitialize", { method: "POST", user: ADMIN });
    const response = await handleSystemMgmtRoutes(adminEvent, cms, "t1" as never, [
      "system",
      "reinitialize",
    ]);
    expect(response.status).toBe(200);
    expect(reinitialize).toHaveBeenCalledWith(true);
  });

  it("blocks author automation delete and patch mutations at the handler boundary", async () => {
    for (const method of ["DELETE", "PATCH"] as const) {
      const event = apiEvent("/api/automations/flow-1", { method, user: AUTHOR });
      await expect(
        handleAutomationRoutes(event, {} as LocalCMS, "t1" as never, ["automations", "flow-1"]),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    }

    const anonymous = apiEvent("/api/automations/flow-1", { method: "DELETE", user: null });
    await expect(
      handleAutomationRoutes(anonymous, {} as LocalCMS, "t1" as never, ["automations", "flow-1"]),
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });
});
