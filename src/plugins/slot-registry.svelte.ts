/**
 * @file src\plugins\slot-registry.svelte.ts
 * @description Registry for managing UI slots and injection zones
 *
 * Rune-based (`$state`) version counter so late slot registrations (e.g. the
 * plugin index bundled into a lazy route node, or onMount registrations) re-run
 * the Slot renderer's `$derived` — without it, slots registered after the first
 * render never appear (empty plugin workspaces, missing audit-history, ...).
 */

import { logger } from "@utils/logger";
import type { InjectionZone, PluginSlot } from "./types";

/** Actor identity used to gate a slot by its `permissions` role list. */
export interface SlotActor {
  isAdmin?: boolean;
  role?: string | null;
  roleIds?: readonly unknown[] | null;
  roles?: readonly { _id?: unknown; name?: unknown }[] | null;
}

/**
 * Decide whether a slot's `permissions` role list admits the given actor.
 *
 * A slot with no `permissions` (or an empty list) is unrestricted. Otherwise an
 * admin is always admitted (override), and a non-admin is admitted only when one
 * of their role ids / role names matches an entry in the list (case-insensitive).
 *
 * ### Fail-closed
 * A restricted slot denies an unknown/unauthenticated actor: the registry never
 * renders a slot whose declared roles it cannot match.
 */
export function slotAllowedForActor(
  permissions: readonly string[] | undefined,
  actor: SlotActor | null | undefined,
): boolean {
  if (!permissions || permissions.length === 0) return true;
  if (actor?.isAdmin === true) return true;
  if (!actor) return false;

  const allowed = new Set<string>();
  for (const raw of permissions) {
    const value = typeof raw === "string" ? raw : String(raw);
    const trimmed = value.trim().toLowerCase();
    if (trimmed) allowed.add(trimmed);
  }
  if (allowed.size === 0) return true;

  const keys: string[] = [];
  const push = (value: unknown): void => {
    if (value === undefined || value === null) return;
    const text = typeof value === "string" ? value : String(value);
    const trimmed = text.trim().toLowerCase();
    if (trimmed) keys.push(trimmed);
  };
  push(actor.role);
  if (Array.isArray(actor.roleIds)) for (const id of actor.roleIds) push(id);
  if (Array.isArray(actor.roles)) {
    for (const role of actor.roles) {
      if (!role || typeof role !== "object") continue;
      push(role._id);
      push(role.name);
    }
  }
  return keys.some((key) => allowed.has(key));
}

class SlotRegistry {
  private readonly slots: Map<InjectionZone, PluginSlot[]> = new Map();
  /** Bumped on every register so reactive consumers re-read the registry. */
  version = $state(0);

  /**
   * Register a new slot
   */
  register(slot: PluginSlot) {
    const existing = this.slots.get(slot.zone) || [];
    // Deduplicate: replace existing slot with same id (HMR / re-evaluation safety)
    const dupIndex = existing.findIndex((s) => s.id === slot.id);
    if (dupIndex !== -1) {
      existing[dupIndex] = slot;
      logger.debug(`[SlotRegistry] Replaced duplicate slot '${slot.id}' in zone '${slot.zone}'`);
    } else {
      existing.push(slot);
      logger.debug(`[SlotRegistry] Registered slot '${slot.id}' in zone '${slot.zone}'`);
    }
    // Sort by position (ascending), default to 0
    existing.sort((a, b) => (a.position || 0) - (b.position || 0));
    this.slots.set(slot.zone, existing);
    this.version += 1;
  }

  /**
   * Get all slots for a specific zone
   */
  getSlots(zone: InjectionZone): PluginSlot[] {
    return this.slots.get(zone) || [];
  }

  /**
   * Get the slots for a zone that the given actor may render (see
   * `slotAllowedForActor`). Unrestricted slots and admin callers pass through;
   * a restricted slot is dropped when the actor's roles do not match.
   */
  getSlotsForActor(zone: InjectionZone, actor: SlotActor | null | undefined): PluginSlot[] {
    return this.getSlots(zone).filter((slot) => slotAllowedForActor(slot.permissions, actor));
  }

  /**
   * Clear all slots (useful for HMR or testing)
   */
  clear() {
    this.slots.clear();
    this.version += 1;
  }
}

export const slotRegistry = new SlotRegistry();

export type PluginWorkspaceAccessStatus = "allowed" | "denied" | "unavailable";

export interface PluginWorkspaceAccess {
  status: PluginWorkspaceAccessStatus;
  /** Role names declared by the matching workspace slots (empty if unrestricted). */
  requiredRoles: string[];
}

/**
 * Resolve whether the active plugin workspace can render for this actor.
 *
 * Distinguishes a missing workspace (unknown or disabled plugin) from an RBAC
 * denial so the overlay can tell the user why it is empty instead of painting a
 * blank shell. Mirrors the same matching rules `<Slot>` uses: slots must belong
 * to the active plugin (or have no plugin id) and pass their `condition`; then
 * `slotAllowedForActor` decides access.
 */
export function resolvePluginWorkspaceAccess(
  pluginId: string | null | undefined,
  actor: SlotActor | null | undefined,
): PluginWorkspaceAccess {
  if (!pluginId) return { status: "unavailable", requiredRoles: [] };

  const candidates = slotRegistry.getSlots("plugin_workspace").filter((slot) => {
    if (slot.pluginId && slot.pluginId !== pluginId) return false;
    return !slot.condition || slot.condition({ activePluginId: pluginId });
  });
  if (candidates.length === 0) return { status: "unavailable", requiredRoles: [] };

  const requiredRoles: string[] = [];
  const seen = new Set<string>();
  for (const slot of candidates) {
    for (const raw of slot.permissions ?? []) {
      const value = typeof raw === "string" ? raw.trim() : String(raw).trim();
      const key = value.toLowerCase();
      if (!value || seen.has(key)) continue;
      seen.add(key);
      requiredRoles.push(value);
    }
  }

  const allowed = candidates.some((slot) => slotAllowedForActor(slot.permissions, actor));
  return { status: allowed ? "allowed" : "denied", requiredRoles };
}
