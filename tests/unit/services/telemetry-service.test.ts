/**
 * @file tests/unit/services/telemetry-service.test.ts
 * @description Tests for telemetry service
 *
 * Tests:
 * - Environment checks
 * - Test mode detection
 * - CI detection
 * - Vitest detection
 * - Node env detection
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { TelemetryService, telemetryService } from "@src/services/observability/telemetry-service";

// Boundary mock: the payload path must not depend on worker-global DB state.
// A sibling test file can register a *disconnected* adapter on the global
// registry, which would make `dbAdapter.isConnected()` answer false and send
// `checkUpdateStatus` down the early-return branch before the payload is built.
vi.mock("@src/databases/db", () => ({
  getPrivateEnv: () => ({}),
  dbAdapter: {
    isConnected: () => true,
  },
}));

describe("TelemetryService Environment Checks", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("should return test_mode status when TEST_MODE is true", async () => {
    vi.stubEnv("TEST_MODE", "true");
    const result = (await telemetryService.checkUpdateStatus()) as any;
    expect(result.status).toBe("test_mode");
  });

  it("should return test_mode status when CI is true", async () => {
    vi.stubEnv("CI", "true");
    const result = (await telemetryService.checkUpdateStatus()) as any;
    expect(result.status).toBe("test_mode");
  });

  it("should return test_mode status when VITEST is true", async () => {
    vi.stubEnv("VITEST", "true");
    const result = (await telemetryService.checkUpdateStatus()) as any;
    expect(result.status).toBe("test_mode");
  });

  it("should return test_mode status when NODE_ENV is test", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const result = (await telemetryService.checkUpdateStatus()) as any;
    expect(result.status).toBe("test_mode");
  });

  it("should not crash when checking status without env vars", async () => {
    vi.stubEnv("TEST_MODE", undefined);
    vi.stubEnv("CI", undefined);
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("NODE_ENV", undefined);
    const egressMod = await import("@utils/egress-guard");
    const validateSpy = vi
      .spyOn(egressMod, "validateEgressUrl")
      .mockResolvedValue(new URL("https://telemetry.sveltycms.com/api/check-update"));
    const safeFetchSpy = vi.spyOn(egressMod, "safeFetch").mockResolvedValue({
      success: true,
      status: 200,
      body: JSON.stringify({ status: "ok" }),
      headers: { "content-type": "application/json" },
    });
    const result = await telemetryService.checkUpdateStatus();
    expect(result).toBeDefined();
    safeFetchSpy.mockRestore();
    validateSpy.mockRestore();
  });

  it("should send the documented plaintext payload contract with themes included", async () => {
    vi.stubEnv("TEST_MODE", undefined);
    vi.stubEnv("CI", undefined);
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("NODE_ENV", "production");
    // CI sets `DO_NOT_TRACK=1` at the workflow level (ci.yml env) and the
    // service honours it by disabling telemetry — without clearing it the
    // payload branch is never reached and this test only fails on CI.
    vi.stubEnv("DO_NOT_TRACK", undefined);
    vi.stubEnv("SVELTY_TELEMETRY_DISABLED", undefined);

    const settingsServiceMod = await import("@src/services/core/settings-service");
    const egressMod = await import("@utils/egress-guard");
    vi.spyOn(settingsServiceMod, "getPrivateSetting").mockResolvedValue("test-client-secret-123");
    vi.spyOn(telemetryService, "register").mockResolvedValue("test-client-secret-123");
    const validateSpy = vi
      .spyOn(egressMod, "validateEgressUrl")
      .mockResolvedValue(new URL("https://telemetry.sveltycms.com/api/check-update"));
    let capturedBody: any = null;
    const safeFetchSpy = vi.spyOn(egressMod, "safeFetch").mockImplementation(async (_url, init) => {
      if (init?.body) {
        try {
          const parsed = JSON.parse(init.body as string);
          if (parsed.payload) {
            capturedBody = parsed;
          }
        } catch {}
      }
      return {
        success: true,
        status: 200,
        body: JSON.stringify({ status: "ok" }),
        headers: { "content-type": "application/json" },
      };
    });

    await telemetryService.checkUpdateStatus();
    expect(capturedBody).toBeDefined();
    // Wire contract (telemetry-ecology.mdx §4): auth fields at the top level,
    // metrics in `payload`. The receiver validates `payload.current_version`
    // in plaintext, so the payload must NOT be replaced by a ciphertext
    // envelope (that answered 400 "Invalid version").
    expect(capturedBody.encrypted).toBeUndefined();
    expect(typeof capturedBody.signature).toBe("string");
    expect(typeof capturedBody.timestamp).toBe("number");
    expect(typeof capturedBody.payload.current_version).toBe("string");
    expect(typeof capturedBody.payload.installation_id).toBe("string");

    expect(Array.isArray(capturedBody.payload.themes)).toBe(true);
    expect(capturedBody.payload.themes).toContain("default");
    expect(Array.isArray(capturedBody.payload.widgets)).toBe(true);
    expect(Array.isArray(capturedBody.payload.dashboard_widgets)).toBe(true);
    expect(Array.isArray(capturedBody.payload.plugins)).toBe(true);

    safeFetchSpy.mockRestore();
    validateSpy.mockRestore();
  });
});

describe("TelemetryService egress-guard paths", () => {
  function enableOutboundTelemetry() {
    vi.stubEnv("TEST_MODE", undefined);
    vi.stubEnv("CI", undefined);
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DO_NOT_TRACK", undefined);
    vi.stubEnv("SVELTY_TELEMETRY_DISABLED", undefined);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("surfaces the receiver detail when the update check response is unsuccessful", async () => {
    enableOutboundTelemetry();
    const settingsServiceMod = await import("@src/services/core/settings-service");
    const egressMod = await import("@utils/egress-guard");
    vi.spyOn(settingsServiceMod, "getPrivateSetting").mockResolvedValue("test-client-secret-123");
    const validateSpy = vi
      .spyOn(egressMod, "validateEgressUrl")
      .mockResolvedValue(new URL("https://telemetry.sveltycms.com/api/check-update"));
    const safeFetchSpy = vi.spyOn(egressMod, "safeFetch").mockResolvedValue({
      success: false,
      status: 400,
      body: "Invalid version",
      error: "rejected",
      headers: {},
    });

    const service = new TelemetryService();
    const result = (await service.checkUpdateStatus()) as { status: string };

    expect(result.status).toBe("error");
    expect(validateSpy).toHaveBeenCalledWith("https://telemetry.sveltycms.com/api/check-update");
    expect(safeFetchSpy).toHaveBeenCalledWith(
      "https://telemetry.sveltycms.com/api/check-update",
      expect.objectContaining({ method: "POST", timeoutMs: 10_000 }),
    );
  });

  it("registers an installation through the guarded registration endpoint", async () => {
    const settingsServiceMod = await import("@src/services/core/settings-service");
    const egressMod = await import("@utils/egress-guard");
    const validateSpy = vi
      .spyOn(egressMod, "validateEgressUrl")
      .mockResolvedValue(new URL("https://telemetry.sveltycms.com/api/register"));
    const safeFetchSpy = vi.spyOn(egressMod, "safeFetch").mockResolvedValue({
      success: true,
      status: 200,
      body: JSON.stringify({ secret: "registered-secret" }),
      headers: {},
    });
    const setPrivateSettingSpy = vi
      .spyOn(settingsServiceMod, "setPrivateSetting")
      .mockResolvedValue(undefined as never);

    const service = new TelemetryService();
    const secret = await service.register("install-123");

    expect(secret).toBe("registered-secret");
    expect(validateSpy).toHaveBeenCalledWith("https://telemetry.sveltycms.com/api/register");
    expect(safeFetchSpy).toHaveBeenCalledWith(
      "https://telemetry.sveltycms.com/api/register",
      expect.objectContaining({ method: "POST", timeoutMs: 5000 }),
    );
    expect(setPrivateSettingSpy).toHaveBeenCalledWith(
      "TELEMETRY_CLIENT_SECRET",
      "registered-secret",
    );
  });

  it("pings the update and registration endpoints through the egress guard", async () => {
    const egressMod = await import("@utils/egress-guard");
    const validateSpy = vi
      .spyOn(egressMod, "validateEgressUrl")
      .mockImplementation(async (url: string) => new URL(url));
    const safeFetchSpy = vi.spyOn(egressMod, "safeFetch").mockImplementation(async (_url, init) => {
      if (init?.method === "GET") {
        return {
          success: true,
          status: 200,
          body: JSON.stringify({ status: "ok" }),
          headers: {},
        };
      }
      return { success: false, status: 503, error: "registration down", headers: {} };
    });

    const service = new TelemetryService();
    const results = (await service.diagnoseConnection()) as {
      steps: Array<{ name: string; status: string; detail: string }>;
    };

    const endpointStep = results.steps.find((step) => step.name === "ping_endpoint");
    expect(endpointStep).toMatchObject({ status: "ok" });
    expect(endpointStep!.detail).toContain("Received 200 OK");
    const registrationStep = results.steps.find((step) => step.name === "ping_registration");
    expect(registrationStep).toMatchObject({ status: "error" });
    expect(registrationStep!.detail).toContain("503");
    expect(validateSpy).toHaveBeenCalledWith("https://telemetry.sveltycms.com/api/check-update");
    expect(validateSpy).toHaveBeenCalledWith("https://telemetry.sveltycms.com/api/register");
    expect(safeFetchSpy).toHaveBeenCalledWith(
      "https://telemetry.sveltycms.com/api/check-update",
      expect.objectContaining({ method: "GET", timeoutMs: 4000 }),
    );
    expect(safeFetchSpy).toHaveBeenCalledWith(
      "https://telemetry.sveltycms.com/api/register",
      expect.objectContaining({ method: "OPTIONS", timeoutMs: 4000 }),
    );
  });

  it("records a failed health ping with the egress status", async () => {
    const egressMod = await import("@utils/egress-guard");
    vi.spyOn(egressMod, "validateEgressUrl").mockResolvedValue(
      new URL("https://telemetry.sveltycms.com/api/check-update"),
    );
    vi.spyOn(egressMod, "safeFetch").mockResolvedValue({
      success: false,
      status: 502,
      error: "bad gateway",
      headers: {},
    });

    const service = new TelemetryService();
    const results = (await service.diagnoseConnection()) as {
      steps: Array<{ name: string; status: string; detail: string }>;
    };

    const endpointStep = results.steps.find((step) => step.name === "ping_endpoint");
    expect(endpointStep).toMatchObject({ status: "error" });
    expect(endpointStep!.detail).toContain("502");
    const registrationStep = results.steps.find((step) => step.name === "ping_registration");
    expect(registrationStep).toMatchObject({ status: "error" });
    expect(registrationStep!.detail).toContain("502");
  });
});
