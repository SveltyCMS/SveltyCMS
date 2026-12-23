/**
 * @file tests/unit/hooks/system-state-security.test.ts
 * @description Security-focused tests for handleSystemState host validation.
 *
 * Features:
 * - Localhost trust validation
 * - Configured host validation (HOST_DEV/HOST_PROD)
 * - Untrusted host blocking (403)
 * - Bootstrap route allowing/blocking
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";

// Hoist mocks for Bun
vi.mock("@src/utils/server/setup-check", () => ({
  isSetupComplete: vi.fn(() => true),
  getSetupState: vi.fn(() => Promise.resolve("COMPLETE")),
  peekSetupState: vi.fn(() => null),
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

// Disable TEST_MODE early to run hook logic
const originalTestMode = process.env.TEST_MODE;

import {
  setSystemState,
  resetSystemState,
  updateServiceHealth,
} from "@src/stores/system/state.svelte.ts";
import { handleSystemState } from "@src/hooks/handle-system-state";
import { isSetupComplete, getSetupState, SetupState } from "@src/utils/server/setup-check";
import { createMockEvent } from "./hooks-fixtures";

const mockResolve = vi.fn(() => Promise.resolve(new Response("OK", { status: 200 })));

describe("handleSystemState - Host Validation Security", () => {
  beforeEach(() => {
    resetSystemState();
    mockResolve.mockClear();

    // Reset healthy status to all services
    const services = ["database", "auth", "cache", "contentSystem", "themeManager", "widgets"];
    for (const s of services) {
      updateServiceHealth(s as any, "healthy", "Mocked");
    }

    // Set default test hosts
    process.env.HOST_PROD = "sveltycms.com";
    process.env.HOST_DEV = "dev.sveltycms.com";
    process.env.NODE_ENV = "development"; // Ensure isTrustedHost uses HOST_DEV

    // Ensure TEST_MODE is disabled for hook logic
    process.env.TEST_MODE = "false";

    // Reset mocks (setup is complete)
    vi.mocked(isSetupComplete).mockReturnValue(true);
    vi.mocked(getSetupState).mockResolvedValue(SetupState.COMPLETE);
  });

  afterAll(() => {
    process.env.TEST_MODE = originalTestMode;
  });

  it("should allow bootstrap routes on localhost in any state (dev)", async () => {
    setSystemState("IDLE");
    const event = createMockEvent("/login", { hostname: "localhost:5173" });
    const response = await handleSystemState({ event, resolve: mockResolve });
    expect(response.status).toBe(200);
  });

  it("should allow bootstrap routes on configured HOST_DEV in dev mode", async () => {
    // Note: If dev is false, it uses HOST_PROD. We set both to local-ish names.
    setSystemState("IDLE");
    const event = createMockEvent("/login", { hostname: "dev.sveltycms.com" });
    const response = await handleSystemState({ event, resolve: mockResolve });
    expect(response.status).toBe(200);
  });

  it("should block bootstrap routes on untrusted hosts during restricted states", async () => {
    setSystemState("IDLE");
    process.env.HOST_DEV = "localhost";
    const event = createMockEvent("/login", { hostname: "attacker.com" });

    try {
      await handleSystemState({ event, resolve: mockResolve });
      expect(true).toBe(false); // Should not reach here
    } catch (err: any) {
      expect(err.status).toBe(403);
      expect(err.message || err.body?.message).toContain("Access from untrusted host blocked");
    }
  });

  it("should allow /api/auth routes as they are now bootstrap routes", async () => {
    setSystemState("MAINTENANCE");
    const event = createMockEvent("/api/auth/session");
    const response = await handleSystemState({ event, resolve: mockResolve });
    expect(response.status).toBe(200);
  });

  it("should block non-bootstrap routes during MAINTENANCE even on trusted host", async () => {
    setSystemState("MAINTENANCE");
    const event = createMockEvent("/api/content/entries");

    // API routes return error Response via handleApiError
    const response = await handleSystemState({ event, resolve: mockResolve });
    expect(response.status).toBe(503);
    // Check that it's a JSON error response
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.code).toBe("SYSTEM_MAINTENANCE");
  });

  it("should allow /api/content/version if it is added to bootstrap routes", async () => {
    setSystemState("IDLE");
    const event = createMockEvent("/api/content/version");
    const response = await handleSystemState({ event, resolve: mockResolve });
    expect(response.status).toBe(200);
  });

  it("should correctly handle SETUP state with root redirect", async () => {
    vi.mocked(isSetupComplete).mockReturnValue(false);
    vi.mocked(getSetupState).mockResolvedValue(SetupState.MISSING_ADMIN); // Anything but COMPLETE

    setSystemState("SETUP");
    const event = createMockEvent("/");
    const response = await handleSystemState({ event, resolve: mockResolve });

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/setup");
  });
});
