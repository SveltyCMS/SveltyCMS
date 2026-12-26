/**
 * @file tests/unit/services/sdk/namespaces/virtual-collections-namespace.test.ts
 * @description Unit tests for the virtual collections LocalCMS namespace.
 *
 * Features:
 * - forwards caller roles to the virtual query engine for find/findById
 * - gates listSchemas on collections:read / collection:read for authenticated users
 * - allows listSchemas without a user (public/default tenant path)
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  executeVirtualRead: vi.fn(),
  executeVirtualFindById: vi.fn(),
  executeVirtualEnrichByKeys: vi.fn(),
  executeVirtualWrite: vi.fn(),
  listVirtualCollections: vi.fn(),
  getConnectorById: vi.fn(),
  getConnectorInstance: vi.fn(),
  sanitizeConnector: vi.fn(),
  hasPermissionWithRoles: vi.fn(),
  pluginGet: vi.fn(),
  pluginGetState: vi.fn(),
}));

vi.mock("@plugins/unified-data-hub/server/virtual-query-engine", () => ({
  executeVirtualRead: h.executeVirtualRead,
  executeVirtualFindById: h.executeVirtualFindById,
}));

vi.mock("@plugins/unified-data-hub/server/native-virtual-stitch", () => ({
  executeVirtualEnrichByKeys: h.executeVirtualEnrichByKeys,
}));

vi.mock("@plugins/unified-data-hub/server/virtual-write-engine", () => ({
  executeVirtualWrite: h.executeVirtualWrite,
}));

vi.mock("@plugins/unified-data-hub/server/connector-registry", () => ({
  listVirtualCollections: h.listVirtualCollections,
  getConnectorById: h.getConnectorById,
  getConnectorInstance: h.getConnectorInstance,
  sanitizeConnector: h.sanitizeConnector,
}));

vi.mock("@src/databases/auth/permissions", () => ({
  hasPermissionWithRoles: h.hasPermissionWithRoles,
}));

vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: {
    get: h.pluginGet,
    getPluginState: h.pluginGetState,
  },
}));

import { VirtualCollectionsNamespace } from "@src/services/sdk/namespaces/virtual-collections-namespace";

const DB = { marker: "adapter" } as never;
const ROLES = [{ _id: "role-1", name: "editor" }];

describe("VirtualCollectionsNamespace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.pluginGet.mockReturnValue({ metadata: { enabled: true } });
    h.pluginGetState.mockResolvedValue({ enabled: true });
    h.executeVirtualRead.mockResolvedValue({
      data: [{ id: "order-1" }],
      meta: { count: 1 },
      total: 1,
    });
    h.executeVirtualFindById.mockResolvedValue({ data: { id: "order-1" } });
    h.listVirtualCollections.mockResolvedValue([{ id: "orders" }]);
  });

  it("forwards caller roles to executeVirtualRead in find", async () => {
    const ns = new VirtualCollectionsNamespace(DB);
    const options = { tenantId: "tenant-1", roles: ROLES } as never;

    const result = await ns.find("orders", options);

    expect(h.executeVirtualRead).toHaveBeenCalledWith(DB, "orders", options, ROLES);
    expect(result).toEqual({
      success: true,
      data: [{ id: "order-1" }],
      meta: { count: 1 },
      total: 1,
    });

    await ns.find("orders", { tenantId: "tenant-1" } as never);
    expect(h.executeVirtualRead).toHaveBeenLastCalledWith(
      DB,
      "orders",
      expect.objectContaining({ tenantId: "tenant-1" }),
      [],
    );
  });

  it("forwards caller roles to executeVirtualFindById in findById", async () => {
    const ns = new VirtualCollectionsNamespace(DB);
    const options = { tenantId: "tenant-1", roles: ROLES } as never;

    const result = await ns.findById("orders", "order-1", options);

    expect(h.executeVirtualFindById).toHaveBeenCalledWith(DB, "orders", "order-1", options, ROLES);
    expect(result).toEqual({ success: true, data: { id: "order-1" } });
  });

  it("rejects listSchemas for a user without collections:read or collection:read", async () => {
    h.hasPermissionWithRoles.mockReturnValue(false);
    const ns = new VirtualCollectionsNamespace(DB);

    await expect(
      ns.listSchemas({
        tenantId: "tenant-1",
        user: { _id: "u1", role: "guest" },
        roles: [],
      } as never),
    ).rejects.toThrow("Forbidden: collections:read permission required");

    expect(h.hasPermissionWithRoles).toHaveBeenCalledTimes(2);
    expect(h.listVirtualCollections).not.toHaveBeenCalled();
  });

  it("allows listSchemas with collection:read fallback and without a user", async () => {
    h.hasPermissionWithRoles.mockReturnValueOnce(false).mockReturnValueOnce(true);
    const ns = new VirtualCollectionsNamespace(DB);

    const allowed = await ns.listSchemas({
      tenantId: "tenant-1",
      user: { _id: "u2", role: "editor" },
      roles: [{ _id: "role-editor", name: "editor" }],
    } as never);

    expect(allowed).toEqual({ success: true, data: [{ id: "orders" }] });
    expect(h.listVirtualCollections).toHaveBeenCalledWith(DB, "tenant-1");

    h.listVirtualCollections.mockClear();
    const anonymous = await ns.listSchemas({ tenantId: "tenant-2" } as never);
    expect(anonymous).toEqual({ success: true, data: [{ id: "orders" }] });
    expect(h.listVirtualCollections).toHaveBeenCalledWith(DB, "tenant-2");
  });
});
