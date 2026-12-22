/**
 * @file tests/unit/setup/setup-host-prod-persistence.test.ts
 * @description Regression pin for setup completion persisting `HOST_PROD`.
 *
 * The wizard seeds `HOST_PROD` with the vendor placeholder `https://sveltycms.com`
 * and must replace it with the operator's real origin on completion. `completeSetup`
 * persists `normalizeProductionUrl(system.hostProd)` — the bare origin — under the
 * `public` system category, and leaves the placeholder untouched when the value is
 * malformed/empty. This drives the real `completeSetup` while mocking the heavy
 * provisioning/auth boundary so the persistence branch is exercised directly.
 *
 * ### Features:
 * - valid `hostProd` → `HOST_PROD` persisted as scheme://host only
 * - invalid/empty `hostProd` → placeholder stays (no `HOST_PROD` write)
 * - a sibling system field (`TIMEZONE`) still saves in both cases
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// The global `@src/databases/db` mock (`dbFactory`) omits the `initializeWithConfig`
// named export that `completeSetup` destructures, so re-mock it here with the two
// exports this setup path consumes (`setup-mocks.ts` is outside this suite's scope).
vi.mock("@src/databases/db", () => ({
  dbAdapter: (globalThis as any).mockDbAdapter,
  initializeWithConfig: vi.fn().mockResolvedValue({ status: "success" }),
}));

vi.mock("@src/services/setup/setup-manager", () => ({
  setupManager: {
    hasStarted: true,
    seedingError: null,
    waitAll: vi.fn().mockResolvedValue(undefined),
    waitTillDone: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@src/services/setup/seed", () => ({
  persistInstallMarket: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/services/setup/write-private-config", () => ({
  updatePrivateConfigMode: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/themes/builtin-defaults", () => ({
  buildBuiltinAdminThemeConfig: vi.fn().mockReturnValue({ name: "SveltyCMS Monochrome" }),
}));

vi.mock("@src/services/core/theme-file-sync", () => ({
  importThemeFromJson: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/services/core/admin-theme-service", () => ({
  adminThemeService: {
    listThemes: vi.fn().mockResolvedValue([]),
    activateTheme: vi.fn().mockResolvedValue(undefined),
  },
}));

// Keep the real `resolveSqlitePath` (setup-utils imports it) while no-op'ing the
// private-config writes that would otherwise touch config/private.test.ts.
vi.mock("@src/databases/config-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/config-state")>();
  return {
    ...actual,
    clearPrivateConfigCache: vi.fn(),
    loadPrivateConfig: vi.fn().mockResolvedValue(null),
  };
});

vi.mock("@utils/tenant-isolation.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/tenant-isolation.server")>();
  return { ...actual, resetMultiTenantCache: vi.fn() };
});

vi.mock("@src/databases/auth/session-cache", () => ({
  primeSessionMemoryCache: vi.fn(),
}));

vi.mock("@src/databases/auth/session-manager", () => ({
  getDefaultSessionStore: vi.fn().mockReturnValue({}),
}));

vi.mock("@src/databases/auth", () => {
  class MockAuth {
    getUserByEmail = vi.fn().mockResolvedValue(null);
    getUserCount = vi.fn().mockResolvedValue({ success: true, data: 0 });
    createUserAndSession = vi.fn().mockResolvedValue({
      success: true,
      data: { session: { _id: "s1", user_id: "u1" } },
    });
    getUserById = vi.fn().mockResolvedValue({ _id: "u1", email: "a@b.co" });
  }
  return { Auth: MockAuth };
});

import { completeSetup } from "@src/services/setup/setup.server";

const mockDbAdapter = (globalThis as any).mockDbAdapter as {
  system: { preferences: { set: ReturnType<typeof vi.fn> } };
};

const DATABASE = { type: "sqlite", host: "", port: "", name: "sveltycms" } as const;
const ADMIN = {
  username: "qa_admin",
  email: "qa.admin@example.test",
  password: "QaTest!2026#Svelty",
  confirmPassword: "QaTest!2026#Svelty",
};

function setCallsFor(key: string) {
  return mockDbAdapter.system.preferences.set.mock.calls.filter((call: any[]) => call[0] === key);
}

beforeEach(() => {
  mockDbAdapter.system.preferences.set.mockClear();
});

describe("setup completion persists HOST_PROD", () => {
  it("persists the bare origin when hostProd is a valid http(s) URL", async () => {
    await completeSetup({ ...DATABASE }, ADMIN, {
      hostProd: "https://cms.example.test/some/path",
      timezone: "Europe/Berlin",
    });

    const hostProd = setCallsFor("HOST_PROD");
    expect(hostProd).toHaveLength(1);
    expect(hostProd[0][1]).toBe("https://cms.example.test");
    expect(hostProd[0][2]).toEqual({ scope: "system", category: "public" });

    const timezone = setCallsFor("TIMEZONE");
    expect(timezone).toHaveLength(1);
    expect(timezone[0][1]).toBe("Europe/Berlin");
  });

  it("does not write HOST_PROD when hostProd is malformed (placeholder stays)", async () => {
    await completeSetup({ ...DATABASE }, ADMIN, {
      hostProd: "not a url",
      timezone: "Europe/Berlin",
    });

    expect(setCallsFor("HOST_PROD")).toHaveLength(0);
    expect(setCallsFor("TIMEZONE")).toHaveLength(1);
  });

  it("does not write HOST_PROD when hostProd is absent, and still saves sibling fields", async () => {
    await completeSetup({ ...DATABASE }, ADMIN, { timezone: "Europe/Berlin" });

    expect(setCallsFor("HOST_PROD")).toHaveLength(0);
    expect(setCallsFor("TIMEZONE")).toHaveLength(1);
  });
});
