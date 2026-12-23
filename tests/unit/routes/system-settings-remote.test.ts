/**
 * @file tests/unit/routes/system-settings-remote.test.ts
 * @description Unit tests for system settings remote functions (saveSettingsGroup & loadSettingsGroup).
 *
 * Security focus (audit P1): `loadSettingsGroup` used to require only a signed-in
 * session, so any account — the guest role included — could read `SMTP_PASS` and
 * the Google OAuth client secret. These tests pin the read gate (admin for
 * admin-only groups and the `all` aggregate) and the masking of sensitive fields.
 *
 * Features:
 * - Read gate for admin-only groups and the aggregate payload
 * - Sensitive field masking and save delegation for admin sessions
 * - System-operator gate for tenant-wide remote commands
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPreferencesSetMany = vi.fn();
const mockPreferencesGetMany = vi.fn();
const mockPreferencesGet = vi.fn();
const mockInvalidateCache = vi.fn();
const mockSettingsSet = vi.fn();
const mockSettingsGet = vi.fn();

let mockUser: any = { _id: "admin-1", role: "admin", isAdmin: true };
let mockIsAdmin = true;
let mockRoles: any[] = [];

vi.mock("$app/server", () => ({
  query: (_mode: string, fn: any) => fn,
  command: (_mode: string, fn: any) => fn,
  getRequestEvent: () => ({
    locals: {
      user: mockUser,
      isAdmin: mockIsAdmin,
      roles: mockRoles,
      tenantId: "test-tenant",
    },
  }),
}));

vi.mock("@utils/server/request-cms.server", () => ({
  getRequestLocalCMS: async () => ({
    cms: {
      db: {
        system: {
          preferences: {
            setMany: mockPreferencesSetMany,
            getMany: mockPreferencesGetMany,
            get: mockPreferencesGet,
          },
        },
      },
      system: {
        settings: {
          set: mockSettingsSet,
          get: mockSettingsGet,
          invalidateCache: mockInvalidateCache,
        },
      },
    },
    tenantId: "test-tenant",
  }),
  remoteErrorMessage: (err: any, fallback: string) =>
    err instanceof Error ? err.message : fallback,
}));

vi.mock("@src/services/security/field-permission-service", () => ({
  invalidateFieldPermissionCache: vi.fn(),
}));

/**
 * Keep the real catalog (so `email` really is the admin-only group the audit
 * hit) and append one synthetic non-admin group that carries a field flagged
 * `sensitive` — the only way to exercise field-level masking on a path a
 * non-admin can reach.
 */
vi.mock("@src/services/system/settings-groups.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@src/services/system/settings-groups.server")>();
  return {
    ...actual,
    settingsGroups: [
      ...actual.settingsGroups,
      {
        id: "diagnostics",
        name: "Diagnostics",
        icon: "🧪",
        description: "Synthetic non-admin group used to prove field-level masking.",
        enabled: true,
        adminOnly: false,
        fields: [
          {
            key: "DIAG_LABEL",
            label: "Label",
            description: "",
            type: "text",
            category: "public",
          },
          {
            key: "DIAG_TOKEN",
            label: "Token",
            description: "",
            type: "security",
            category: "private",
            sensitive: true,
          },
        ],
      },
    ],
  };
});

import {
  loadSettingsGroup,
  saveSettingsGroup,
} from "@src/routes/(app)/config/system-settings/settings.remote";
import {
  runTenantMigration,
  setMultiTenantConfig,
} from "@src/routes/(app)/config/system-settings/admin.remote";
import { settingsGroups } from "@src/services/system/settings-groups.server";

describe("admin.remote — system-operator gate", () => {
  it("rejects a tenant-bound admin for instance-wide commands", async () => {
    mockUser = {
      _id: "tenant-admin",
      role: "admin",
      isAdmin: true,
      tenantId: "tenant-a",
    };
    mockIsAdmin = true;

    await expect(setMultiTenantConfig({ enabled: true })).resolves.toMatchObject({
      success: false,
      error: "Only administrators can configure multi-tenancy mode.",
    });
    await expect(runTenantMigration({ direction: "to-multi" })).resolves.toMatchObject({
      success: false,
      error: "Only administrators can run tenant migration.",
    });
  });
});

describe("system settings remote functions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUser = { _id: "admin-1", role: "admin", isAdmin: true };
    mockIsAdmin = true;
    mockRoles = [];
    mockPreferencesSetMany.mockResolvedValue({ success: true });
    mockPreferencesGetMany.mockResolvedValue({ success: true, data: {} });
    mockPreferencesGet.mockResolvedValue({ success: true, data: null });
    mockInvalidateCache.mockResolvedValue(undefined);
  });

  describe("saveSettingsGroup", () => {
    it("persists individual setting fields with correct categories and scope", async () => {
      const result = await saveSettingsGroup({
        groupId: "appearance",
        values: {
          SEASONS: true,
          SEASON_REGION: "Western_Europe",
        },
      });

      expect(result.success).toBe(true);
      expect(mockPreferencesSetMany).toHaveBeenCalledTimes(1);

      const [ops, options] = mockPreferencesSetMany.mock.calls[0];
      expect(options.tenantId).toBe("test-tenant");

      expect(ops).toEqual([
        {
          key: "SEASONS",
          value: true,
          category: "public",
          scope: "system",
        },
        {
          key: "SEASON_REGION",
          value: "Western_Europe",
          category: "public",
          scope: "system",
        },
      ]);
      expect(mockInvalidateCache).toHaveBeenCalled();
    });

    it("rejects invalid keys not belonging to the group", async () => {
      const result = await saveSettingsGroup({
        groupId: "appearance",
        values: {
          INVALID_KEY_ATTEMPT: "bad",
        },
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid setting key INVALID_KEY_ATTEMPT");
      expect(mockPreferencesSetMany).not.toHaveBeenCalled();
    });

    it("rejects unauthorized non-admin users with a 403, not a soft failure payload", async () => {
      mockUser = { _id: "user-2", role: "editor", isAdmin: false };
      mockIsAdmin = false;

      // The gate sits BEFORE the try (same as the read path): a swallowed 403
      // would answer 200 `{ success: false }` and read as a data error.
      await expect(
        saveSettingsGroup({
          groupId: "appearance",
          values: { SEASONS: true },
        }),
      ).rejects.toMatchObject({
        status: 403,
        message: "Admin access required for settings management",
      });
      expect(mockPreferencesSetMany).not.toHaveBeenCalled();
      expect(mockSettingsSet).not.toHaveBeenCalled();
    });
  });

  describe("loadSettingsGroup — admin gate (audit P1)", () => {
    /** Signed-in accounts without admin rights: the audit's Guest repro plus Editor. */
    const nonAdminSessions = [
      { label: "Guest", user: { _id: "guest-1", role: "guest", isAdmin: false } },
      { label: "Editor", user: { _id: "editor-1", role: "editor", isAdmin: false } },
    ];

    it("denies non-admin sessions on admin-only groups and the aggregate 'all' with 403 and no database read", async () => {
      for (const session of nonAdminSessions) {
        for (const groupId of ["email", "all"]) {
          mockUser = session.user;
          mockIsAdmin = false;

          await expect(
            loadSettingsGroup({ groupId }),
            `${session.label} on groupId '${groupId}'`,
          ).rejects.toMatchObject({
            status: 403,
            message: "Admin access required for settings management",
          });
        }
      }

      expect(mockPreferencesGetMany).not.toHaveBeenCalled();
      expect(mockPreferencesGet).not.toHaveBeenCalled();
      expect(mockSettingsGet).not.toHaveBeenCalled();
    });

    it("denies every admin-only group in the catalog, not just 'email'", async () => {
      mockUser = { _id: "editor-1", role: "editor", isAdmin: false };
      mockIsAdmin = false;

      const adminOnlyIds = settingsGroups
        .filter((group) => group.adminOnly === true)
        .map((group) => group.id);

      expect(adminOnlyIds.length).toBeGreaterThan(0);
      for (const groupId of adminOnlyIds) {
        await expect(loadSettingsGroup({ groupId })).rejects.toMatchObject({ status: 403 });
      }
      expect(mockPreferencesGetMany).not.toHaveBeenCalled();
    });

    it("denies the aggregate 'general' payload to non-admins", async () => {
      mockUser = { _id: "guest-1", role: "guest", isAdmin: false };
      mockIsAdmin = false;

      await expect(loadSettingsGroup({ groupId: "general" })).rejects.toMatchObject({
        status: 403,
      });
      expect(mockSettingsGet).not.toHaveBeenCalled();
    });

    it("denies an empty or unknown group id to non-admins (aggregate fallthrough)", async () => {
      mockUser = { _id: "editor-1", role: "editor", isAdmin: false };
      mockIsAdmin = false;

      await expect(loadSettingsGroup({ groupId: "" })).rejects.toMatchObject({ status: 403 });
      await expect(loadSettingsGroup({ groupId: "not-a-group" })).rejects.toMatchObject({
        status: 403,
      });
      expect(mockSettingsGet).not.toHaveBeenCalled();
    });

    it("returns 401 for an anonymous caller", async () => {
      mockUser = null;
      mockIsAdmin = false;

      await expect(loadSettingsGroup({ groupId: "email" })).rejects.toMatchObject({
        status: 401,
      });
      expect(mockPreferencesGetMany).not.toHaveBeenCalled();
    });

    it("still serves non-admin-only groups to a signed-in non-admin", async () => {
      mockUser = { _id: "editor-1", role: "editor", isAdmin: false };
      mockIsAdmin = false;
      mockPreferencesGetMany.mockResolvedValue({
        success: true,
        data: { SEASONS: true },
      });

      const result = await loadSettingsGroup({ groupId: "appearance" });

      expect(result.success).toBe(true);
      expect(result.values).toEqual({ SEASONS: true });
    });

    it("still serves admin-only groups verbatim to an admin", async () => {
      mockPreferencesGetMany.mockResolvedValue({
        success: true,
        data: { SMTP_PASS: "smtp-secret" },
      });

      const result = await loadSettingsGroup({ groupId: "email" });

      expect(result.success).toBe(true);
      expect(result.values).toMatchObject({ SMTP_PASS: "smtp-secret" });
      expect(mockPreferencesGetMany).toHaveBeenCalled();
    });
  });

  describe("loadSettingsGroup — sensitive masking (audit P1)", () => {
    it("masks a field flagged sensitive for a non-admin reader", async () => {
      mockUser = { _id: "editor-1", role: "editor", isAdmin: false };
      mockIsAdmin = false;
      mockPreferencesGetMany.mockResolvedValue({
        success: true,
        data: { DIAG_LABEL: "ok", DIAG_TOKEN: "super-secret-token" },
      });

      const result = await loadSettingsGroup({ groupId: "diagnostics" });

      expect(result.success).toBe(true);
      expect(result.values).toMatchObject({ DIAG_LABEL: "ok", DIAG_TOKEN: "••••••••" });
      expect(JSON.stringify(result.values)).not.toContain("super-secret-token");
    });

    it("masks credential-shaped keys that the field catalog does not flag", async () => {
      mockUser = { _id: "editor-1", role: "editor", isAdmin: false };
      mockIsAdmin = false;
      // A legacy group document merged in verbatim may carry keys outside the catalog.
      mockPreferencesGet.mockResolvedValue({
        success: true,
        data: { SMTP_PASS: "smtp-secret", GOOGLE_CLIENT_SECRET: "oauth-secret" },
      });

      const result = await loadSettingsGroup({ groupId: "appearance" });

      expect(result.success).toBe(true);
      expect(result.values).toMatchObject({
        SMTP_PASS: "••••••••",
        GOOGLE_CLIENT_SECRET: "••••••••",
      });
      expect(JSON.stringify(result.values)).not.toContain("smtp-secret");
      expect(JSON.stringify(result.values)).not.toContain("oauth-secret");
    });

    it("leaves an unset sensitive field empty instead of masking", async () => {
      mockUser = { _id: "editor-1", role: "editor", isAdmin: false };
      mockIsAdmin = false;
      mockPreferencesGetMany.mockResolvedValue({
        success: true,
        data: { DIAG_LABEL: "ok", DIAG_TOKEN: "" },
      });

      const result = await loadSettingsGroup({ groupId: "diagnostics" });

      expect(result.values).toMatchObject({ DIAG_TOKEN: "" });
    });
  });

  describe("loadSettingsGroup", () => {
    it("loads fields by keys without throwing on undefined or null preferences", async () => {
      mockPreferencesGetMany.mockResolvedValue({
        success: true,
        data: {
          SEASONS: true,
          SEASON_REGION: "Western_Europe",
        },
      });

      const result = await loadSettingsGroup({
        groupId: "appearance",
        bypassCache: true,
      });

      expect(result.success).toBe(true);
      expect(result.values).toEqual({
        SEASONS: true,
        SEASON_REGION: "Western_Europe",
      });
      expect(mockPreferencesGetMany).toHaveBeenCalledWith(
        ["SEASONS", "SEASON_REGION"],
        expect.objectContaining({ scope: "system", tenantId: "test-tenant" }),
      );
      expect(mockInvalidateCache).toHaveBeenCalled();
    });

    it("handles database returning undefined/null gracefully without throwing 'Cannot read properties of undefined'", async () => {
      mockPreferencesGetMany.mockResolvedValue(undefined as any);
      mockPreferencesGet.mockResolvedValue(undefined as any);

      const result = await loadSettingsGroup({
        groupId: "appearance",
      });

      expect(result.success).toBe(true);
      expect(result.values).toEqual({});
    });
  });
});
