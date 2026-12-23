/**
 * @file tests/unit/content/context.test.ts
 * @description Unit tests for the client-safe content context hydration bridge.
 *
 * Runs under jsdom so `isBrowser` is true and the live-sync bootstrap path is
 * exercised. The content store and SSE module are mocked at the boundary.
 */
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

const contentStoreMock = vi.hoisted(() => ({
  contentVersion: 1,
  sync: vi.fn(),
  initState: "uninitialized" as string,
}));

const contentLiveSyncMock = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
}));

vi.mock("@stores/content-registry.svelte", () => ({ contentStore: contentStoreMock }));
vi.mock("@src/content/content-sse.svelte", () => ({ contentLiveSync: contentLiveSyncMock }));

import { initializeContent } from "@src/content/context";

describe("initializeContent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    contentStoreMock.initState = "uninitialized";
    contentStoreMock.sync.mockReset();
    contentLiveSyncMock.start.mockReset();
  });

  it("syncs nodes, marks initialized, and starts live sync in the browser", async () => {
    await initializeContent(
      { contentNodes: [{ _id: "n1" } as never], tenantId: "t1" },
      { enableLiveSync: true },
    );

    expect(contentStoreMock.sync).toHaveBeenCalledWith([{ _id: "n1" }]);
    expect(contentStoreMock.initState).toBe("initialized");
    expect(contentLiveSyncMock.start).toHaveBeenCalled();
  });

  it("does not start live sync when disabled", async () => {
    await initializeContent({ contentNodes: [] }, { enableLiveSync: false });

    expect(contentLiveSyncMock.start).not.toHaveBeenCalled();
  });

  it("does not re-mark initState when already initialized", async () => {
    contentStoreMock.initState = "initialized";

    await initializeContent(undefined);

    expect(contentStoreMock.initState).toBe("initialized");
    expect(contentLiveSyncMock.start).toHaveBeenCalled();
  });
});
