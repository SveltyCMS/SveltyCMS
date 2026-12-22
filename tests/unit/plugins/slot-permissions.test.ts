/**
 * @file tests/unit/plugins/slot-permissions.test.ts
 * @description Slot permission enforcement: a plugin slot that declares
 * `permissions: string[]` (e.g. the Smart Importer workspace `["admin","developer"]`)
 * is only rendered for an actor whose role matches — admins always pass, a
 * restricted slot fails closed for unknown/unauthenticated actors.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  resolvePluginWorkspaceAccess,
  slotAllowedForActor,
  slotRegistry,
  type SlotActor,
} from "@src/plugins/slot-registry.svelte.ts";
import type { PluginSlot } from "@src/plugins/types";

describe("slotAllowedForActor", () => {
  it("allows a slot with no declared permissions", () => {
    expect(slotAllowedForActor(undefined, null)).toBe(true);
    expect(slotAllowedForActor([], null)).toBe(true);
  });

  it("admins are always admitted (override)", () => {
    expect(slotAllowedForActor(["admin"], { isAdmin: true })).toBe(true);
    expect(slotAllowedForActor(["developer"], { isAdmin: true, role: "editor" })).toBe(true);
  });

  it("matches a role id case-insensitively", () => {
    expect(slotAllowedForActor(["admin", "developer"], { role: "developer" })).toBe(true);
    expect(slotAllowedForActor(["admin", "developer"], { role: "editor" })).toBe(false);
    expect(slotAllowedForActor(["ADMIN"], { role: "admin" })).toBe(true);
  });

  it("matches role ids and role names from the actor", () => {
    expect(slotAllowedForActor(["developer"], { roleIds: ["editor", "developer"] })).toBe(true);
    expect(
      slotAllowedForActor(["Developer"], { roles: [{ _id: "dev-1", name: "Developer" }] }),
    ).toBe(true);
  });

  it("fails closed for unknown or unauthenticated actors", () => {
    expect(slotAllowedForActor(["admin"], null)).toBe(false);
    expect(slotAllowedForActor(["admin"], {} as SlotActor)).toBe(false);
    expect(slotAllowedForActor(["admin"], { role: "guest" })).toBe(false);
  });
});

describe("slotRegistry.getSlotsForActor", () => {
  beforeEach(() => slotRegistry.clear());

  function slot(id: string, permissions?: string[]): PluginSlot {
    return {
      id,
      zone: "config_grid",
      component: () => Promise.resolve({}),
      ...(permissions ? { permissions } : {}),
    };
  }

  it("filters restricted slots by role, keeping unrestricted slots", () => {
    slotRegistry.register(slot("migration", ["admin", "developer"]));
    slotRegistry.register(slot("unrestricted"));

    expect(
      slotRegistry.getSlotsForActor("config_grid", { role: "developer" }).map((s) => s.id),
    ).toEqual(["migration", "unrestricted"]);

    expect(
      slotRegistry.getSlotsForActor("config_grid", { role: "editor" }).map((s) => s.id),
    ).toEqual(["unrestricted"]);
  });

  it("admins see restricted slots too", () => {
    slotRegistry.register(slot("migration", ["admin", "developer"]));
    expect(
      slotRegistry
        .getSlotsForActor("config_grid", { isAdmin: true, role: "admin" })
        .map((s) => s.id),
    ).toEqual(["migration"]);
  });
});

describe("resolvePluginWorkspaceAccess", () => {
  beforeEach(() => slotRegistry.clear());

  function workspaceSlot(pluginId: string, permissions?: string[]): PluginSlot {
    return {
      id: `${pluginId}-workspace`,
      pluginId,
      zone: "plugin_workspace",
      component: () => Promise.resolve({}),
      condition: (ctx: { activePluginId?: string }) => ctx?.activePluginId === pluginId,
      ...(permissions ? { permissions } : {}),
    };
  }

  it("reports a role denial for an Editor opening the Smart Importer workspace", () => {
    slotRegistry.register(workspaceSlot("smart-importer", ["admin", "developer"]));

    expect(resolvePluginWorkspaceAccess("smart-importer", { role: "editor" })).toEqual({
      status: "denied",
      requiredRoles: ["admin", "developer"],
    });
  });

  it("allows developers and admins while keeping the declared roles", () => {
    slotRegistry.register(workspaceSlot("smart-importer", ["admin", "developer"]));

    expect(resolvePluginWorkspaceAccess("smart-importer", { role: "developer" }).status).toBe(
      "allowed",
    );
    expect(
      resolvePluginWorkspaceAccess("smart-importer", { isAdmin: true, role: "editor" }).status,
    ).toBe("allowed");
    expect(resolvePluginWorkspaceAccess("smart-importer", null).status).toBe("denied");
  });

  it("marks unknown plugin ids and missing slots as unavailable", () => {
    slotRegistry.register(workspaceSlot("smart-importer", ["admin", "developer"]));

    expect(resolvePluginWorkspaceAccess("unknown-plugin", { isAdmin: true })).toEqual({
      status: "unavailable",
      requiredRoles: [],
    });
    expect(resolvePluginWorkspaceAccess(null, { isAdmin: true })).toEqual({
      status: "unavailable",
      requiredRoles: [],
    });
  });

  it("allows unrestricted workspaces for non-admins", () => {
    slotRegistry.register(workspaceSlot("forms"));

    expect(resolvePluginWorkspaceAccess("forms", { role: "editor" })).toEqual({
      status: "allowed",
      requiredRoles: [],
    });
  });
});
