/**
 * @file tests/unit/plugins/license-gate.test.ts
 * @description License gates for the Editable Website Live Preview bridge and
 * Unified Data Hub virtual federation reads.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseId } from "@databases/db-interface";
import {
  collectionHasLivePreview,
  EDITABLE_WEBSITE_PLUGIN_ID,
} from "@src/plugins/editable-website/license-gate";
import { executeVirtualRead } from "@plugins/unified-data-hub/server/virtual-query-engine";
import {
  buildWordPressVirtualCollection,
  getWordPressRestEndpoint,
} from "@plugins/unified-data-hub/server/shared-schema/wordpress-rest";

const licenseMock = vi.fn();

vi.mock("@src/utils/license-manager", () => ({
  checkExtensionLicense: (...args: unknown[]) => licenseMock(...args),
}));

vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: {
    get: () => ({ metadata: { enabled: true } }),
    getPluginState: async () => ({ enabled: true }),
  },
}));

vi.mock("@utils/egress-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/egress-guard")>();
  return {
    ...actual,
    validateEgressUrl: vi.fn(async (url: string) => new URL(url)),
    safeFetch: vi.fn(async () => ({
      success: true,
      status: 200,
      body: JSON.stringify([{ id: 1, title: "t", slug: "s", status: "publish" }]),
    })),
  };
});

describe("editable-website/license-gate", () => {
  describe("editable-website license gate", () => {
    beforeEach(() => {
      licenseMock.mockReset();
    });

    it("detects livePreview on string patterns and boolean true", () => {
      expect(collectionHasLivePreview(true)).toBe(true);
      expect(collectionHasLivePreview("/{slug}?lang={lang}")).toBe(true);
      expect(collectionHasLivePreview("")).toBe(false);
      expect(collectionHasLivePreview(undefined)).toBe(false);
    });

    it("requireEditableWebsiteLicense throws 403 when inactive", async () => {
      licenseMock.mockResolvedValue({ active: false, daysRemaining: 0, hasLicense: false });
      const { requireEditableWebsiteLicense } =
        await import("@src/plugins/editable-website/license-gate.server");

      await expect(requireEditableWebsiteLicense()).rejects.toMatchObject({ status: 403 });
      expect(licenseMock).toHaveBeenCalledWith("plugin", EDITABLE_WEBSITE_PLUGIN_ID);
    });

    it("requireEditableWebsiteLicense passes when trial or license is active", async () => {
      licenseMock.mockResolvedValue({ active: true, daysRemaining: 10, hasLicense: false });
      const { requireEditableWebsiteLicense } =
        await import("@src/plugins/editable-website/license-gate.server");

      const status = await requireEditableWebsiteLicense();
      expect(status.active).toBe(true);
    });
  });
});

describe("unified-data-hub/license-gate", () => {
  const TENANT = "default";
  const CONNECTOR_ID = "conn-1" as DatabaseId;
  const COLLECTION_ID = "vc-1" as DatabaseId;

  function createMockDb() {
    const collection = {
      _id: COLLECTION_ID,
      ...buildWordPressVirtualCollection("posts", String(CONNECTOR_ID), TENANT),
      tenantId: TENANT,
      enabled: true,
      createdAt: "2026-07-08T00:00:00.000Z",
      updatedAt: "2026-07-08T00:00:00.000Z",
    };
    collection.source.endpoint = getWordPressRestEndpoint("posts");

    const connector = {
      _id: CONNECTOR_ID,
      tenantId: TENANT,
      name: "REST",
      type: "rest" as const,
      enabled: true,
      config: { baseUrl: "https://blog.example.com" },
      allowedHosts: ["blog.example.com"],
      capabilities: {
        filterPushdown: false,
        sortPushdown: false,
        joinable: false as const,
        maxPageSize: 100,
        supportsTransactions: false,
        staleness: "real-time" as const,
        ttlSeconds: 0,
        writable: true,
      },
      health: "ok" as const,
      createdAt: "2026-07-08T00:00:00.000Z",
      updatedAt: "2026-07-08T00:00:00.000Z",
    };

    return {
      crud: {
        findOne: vi.fn(async (col: string, _query: any) => {
          if (col.includes("virtual_schemas")) {
            return { success: true, data: collection };
          }
          if (col.includes("connectors")) {
            return { success: true, data: connector };
          }
          return { success: true, data: null };
        }),
        findMany: vi.fn(async () => ({ success: true, data: [] })),
        insert: vi.fn(async () => ({ success: true })),
      },
    } as any;
  }

  describe("Unified Data Hub license gate", () => {
    beforeEach(() => {
      licenseMock.mockReset();
    });

    it("allows read when trial is active", async () => {
      licenseMock.mockResolvedValue({ active: true, hasLicense: false, daysRemaining: 7 });
      const result = await executeVirtualRead(createMockDb(), "wp-articles", {
        tenantId: TENANT,
        user: { isAdmin: true },
      });
      expect(result.data.length).toBeGreaterThan(0);
    });

    it("blocks read when license expired and no trial", async () => {
      licenseMock.mockResolvedValue({ active: false, hasLicense: false, daysRemaining: 0 });
      await expect(
        executeVirtualRead(createMockDb(), "wp-articles", {
          tenantId: TENANT,
          user: { isAdmin: true },
        }),
      ).rejects.toMatchObject({ code: "LICENSE_REQUIRED" });
    });

    it("allows read with valid license key", async () => {
      licenseMock.mockResolvedValue({ active: true, hasLicense: true, daysRemaining: null });
      const result = await executeVirtualRead(createMockDb(), "wp-articles", {
        tenantId: TENANT,
        user: { isAdmin: true },
      });
      expect(result.meta.connectorId).toBe(CONNECTOR_ID);
    });
  });
});
