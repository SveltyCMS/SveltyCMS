/**
 * @file tests/unit/services/marketplace-plugin-catalog.test.ts
 * @description Local plugin catalog includes the Unified Data Hub marketplace stub.
 *
 * Features:
 * - Remote marketplace client is mocked; no network calls leave the suite
 * - Local catalog is returned even when the remote marketplace fails
 * - Remote catalog items merge with local-only stubs
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const marketplaceClientMock = vi.hoisted(() => ({
  list: vi.fn(),
}));

vi.mock("@src/services/intelligence/marketplace-client", () => ({
  marketplace: marketplaceClientMock,
}));

vi.mock("@src/plugins", () => ({
  availablePlugins: [],
}));

import { marketplaceService } from "@src/services/core/marketplace-service";

describe("marketplace local plugin catalog", () => {
  beforeEach(() => {
    marketplaceClientMock.list.mockReset();
    marketplaceClientMock.list.mockRejectedValue(new Error("marketplace offline"));
  });

  it("lists Unified Data Hub when type=plugin", async () => {
    const result = await marketplaceService.list({ type: "plugin" });
    const hub = result.items.find((i) => i.id === "plugin-unified-data-hub");
    expect(hub).toBeDefined();
    expect(hub?.type).toBe("plugin");
    expect(hub?.installable).toBe(false);
    expect(hub?.homepageUrl).toContain("unified-data-hub");
    expect(hub?.source).toBe("local");
    expect(result.source).toBe("local");
    expect(result.remoteAvailable).toBe(false);
  });

  it("returns local items when the remote marketplace is unavailable", async () => {
    const result = await marketplaceService.list({});
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every((i) => i.id && i.name)).toBe(true);
    expect(result.items.every((i) => i.source === "local")).toBe(true);
    expect(result.source).toBe("local");
    expect(result.remoteAvailable).toBe(false);
  });

  it("returns installable field as boolean for all items", async () => {
    const result = await marketplaceService.list({ type: "plugin" });
    for (const item of result.items) {
      expect(typeof item.installable).toBe("boolean");
    }
  });

  it("merges remote catalog items while keeping local-only stubs", async () => {
    marketplaceClientMock.list.mockResolvedValue({
      plugins: [
        {
          id: "plugin-remote-demo",
          name: "Remote Demo",
          description: "Remote catalog item",
          type: "plugin",
          version: "1.2.3",
          author: "SveltyCMS",
          installable: true,
        },
      ],
      total: 1,
      page: 1,
      totalPages: 1,
    });

    const result = await marketplaceService.list({ type: "plugin" });
    expect(result.source).toBe("mixed");
    expect(result.remoteAvailable).toBe(true);
    expect(marketplaceClientMock.list).toHaveBeenCalledWith({
      query: undefined,
      type: "plugin",
      limit: 100,
    });

    const remote = result.items.find((i) => i.id === "plugin-remote-demo");
    expect(remote?.source).toBe("remote");
    expect(remote?.installable).toBe(true);
    expect(result.items.find((i) => i.id === "plugin-unified-data-hub")?.source).toBe("local");
  });
});
