/**
 * @file tests/unit/plugins/webmcp-init-server.test.ts
 * @description Server-side WebMCP bootstrap wiring.
 *
 * Features:
 * - registers the headless content tools through registerServerTools when a db adapter is supplied
 * - registers navigation/virtual-collection/builder tools exactly once per init
 * - returns early without registering anything when no db adapter is provided
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  registerServerTools: vi.fn(),
  registerNavigationTools: vi.fn(),
  registerVirtualCollectionTools: vi.fn(),
  registerBuilderServerTools: vi.fn(),
}));

vi.mock("@src/plugins/webmcp/tools/content.server", () => ({
  registerServerTools: h.registerServerTools,
}));

vi.mock("@src/plugins/webmcp/tools/navigation", () => ({
  registerNavigationTools: h.registerNavigationTools,
}));

vi.mock("@src/plugins/webmcp/tools/virtual-collections", () => ({
  registerVirtualCollectionTools: h.registerVirtualCollectionTools,
}));

vi.mock("@src/plugins/webmcp/tools/builder.server", () => ({
  registerBuilderServerTools: h.registerBuilderServerTools,
}));

vi.mock("@utils/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
  },
}));

import { initWebMCPServer } from "@src/plugins/webmcp/init.server";

describe("initWebMCPServer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("registers content, navigation, virtual-collection, and builder tools with the db adapter", async () => {
    const db = { marker: "adapter" } as never;

    await initWebMCPServer(db);

    expect(h.registerServerTools).toHaveBeenCalledTimes(1);
    expect(h.registerServerTools).toHaveBeenCalledWith(db);
    expect(h.registerNavigationTools).toHaveBeenCalledWith(db);
    expect(h.registerVirtualCollectionTools).toHaveBeenCalledWith(db);
    expect(h.registerBuilderServerTools).toHaveBeenCalledTimes(1);
  });

  it("does not register tools when no db adapter is provided", async () => {
    await initWebMCPServer();

    expect(h.registerServerTools).not.toHaveBeenCalled();
    expect(h.registerNavigationTools).not.toHaveBeenCalled();
    expect(h.registerVirtualCollectionTools).not.toHaveBeenCalled();
    expect(h.registerBuilderServerTools).not.toHaveBeenCalled();
  });
});
