/**
 * @file tests/unit/auth/auth-hooks-server.test.ts
 * @description Unit tests for the shared `afterAuthenticate` plugin hook runner.
 *
 * Features:
 * - Skips hooks when no resolved user id is present
 * - Returns null when the plugin registry exposes no `runAuthHooks` runner
 * - Normalizes defaults (ip/userAgent/userHas2FA/tenantId) and forwards overrides
 * - Returns the plugin result unchanged
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthHookResult } from "@src/plugins/types";
import type { User } from "@src/databases/auth/types";

const state = vi.hoisted(() => ({
  registry: null as { runAuthHooks?: ReturnType<typeof vi.fn> } | null,
  runAuthHooks: vi.fn(),
}));

vi.mock("@src/plugins", () => ({
  get pluginRegistry() {
    return state.registry;
  },
}));

import {
  AUTH_HOOK_DENIED_MESSAGE,
  runAfterAuthenticateHooks,
} from "@src/databases/auth/auth-hooks.server";

const USER = { _id: "user-1", is2FAEnabled: true } as unknown as User;

describe("runAfterAuthenticateHooks", () => {
  beforeEach(() => {
    state.runAuthHooks.mockReset();
    state.registry = { runAuthHooks: state.runAuthHooks };
  });

  it("skips hooks when no resolved user id is present", async () => {
    await expect(runAfterAuthenticateHooks({ user: null, method: "password" })).resolves.toBeNull();
    await expect(
      runAfterAuthenticateHooks({
        user: { ...USER, _id: "" } as unknown as User,
        method: "password",
      }),
    ).resolves.toBeNull();
    expect(state.runAuthHooks).not.toHaveBeenCalled();
  });

  it("returns null when the plugin registry has no hook runner", async () => {
    state.registry = {};
    await expect(runAfterAuthenticateHooks({ user: USER, method: "password" })).resolves.toBeNull();
    state.registry = null;
    await expect(runAfterAuthenticateHooks({ user: USER, method: "password" })).resolves.toBeNull();
  });

  it("normalizes the event defaults and forwards the plugin result", async () => {
    const denied: AuthHookResult = { deny: true, message: "blocked" };
    state.runAuthHooks.mockResolvedValueOnce(denied);

    const result = await runAfterAuthenticateHooks({ user: USER, method: "magic_link" });

    expect(result).toBe(denied);
    expect(state.runAuthHooks).toHaveBeenCalledWith({
      user: USER,
      method: "magic_link",
      ip: "",
      userAgent: "",
      userHas2FA: true,
      tenantId: null,
    });
  });

  it("applies explicit overrides for 2FA state, IP, user agent and tenant", async () => {
    const hookResult: AuthHookResult = { requires2FA: true };
    state.runAuthHooks.mockResolvedValueOnce(hookResult);

    const result = await runAfterAuthenticateHooks({
      user: USER,
      method: "passkey",
      ip: "203.0.113.7",
      userAgent: "vitest",
      tenantId: "tenant-a",
      userHas2FA: false,
    });

    expect(result).toBe(hookResult);
    expect(state.runAuthHooks).toHaveBeenCalledWith({
      user: USER,
      method: "passkey",
      ip: "203.0.113.7",
      userAgent: "vitest",
      userHas2FA: false,
      tenantId: "tenant-a",
    });
  });

  it("exposes the default denial message", () => {
    expect(AUTH_HOOK_DENIED_MESSAGE).toBe("Access denied.");
  });
});
