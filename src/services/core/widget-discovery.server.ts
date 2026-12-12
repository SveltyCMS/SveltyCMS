/**
 * @file src/services/core/widget-discovery.server.ts
 * @description
 * Reconciles the widgets found on disk (the scanner) with the widgets stored in
 * the database registry, so the admin UI can offer a one-click enable instead of
 * a manual "Sync Widgets" step.
 *
 * Discovery is read-only and cached per tenant; the only write path is
 * {@link enableAvailableWidgets}, which registers missing rows as inactive and
 * then activates them. WordPress/Drupal ask an administrator to activate each
 * discovered extension; Strapi requires editing config and restarting. The
 * registry is reconciled automatically here, and the administrator is only
 * asked to make the security-relevant decision: activate what was found.
 *
 * Features:
 * - Pure `diffWidgetNames` so the discovered-vs-registered rule is unit-testable
 * - 60 s per-tenant cache: the admin layout can read it on every request
 * - Never throws: a registry read failure degrades to "nothing pending"
 * - Batch enable registers missing rows first, then activates by id
 */

import { dbAdapter } from "@src/databases/db";
import type { DatabaseId, Widget } from "@src/databases/db-interface";
import { logger } from "@utils/logger";
import { widgetRegistryService } from "./widget-registry-service";

export interface WidgetDiscovery {
  /** Discovered by the scanner but absent from the database registry. */
  pending: string[];
  /** Registered in the database but currently inactive. */
  inactive: string[];
  /** Every widget name the scanner found. */
  discovered: string[];
}

const DISCOVERY_TTL_MS = 60_000;
const discoveryCache = new Map<string, { expiresAt: number; value: WidgetDiscovery }>();

/** Names discovered but not yet registered — pure and order-preserving. */
export function diffWidgetNames(
  discovered: readonly string[],
  registered: readonly string[],
): string[] {
  const registeredSet = new Set(registered);
  return discovered.filter((name) => !registeredSet.has(name));
}

/** Drop the cached discovery (call after a registry mutation). */
export function clearWidgetDiscoveryCache(): void {
  discoveryCache.clear();
}

async function readRegisteredWidgets(): Promise<Widget[]> {
  try {
    const result = await dbAdapter.system.widgets.findAll();
    if (!result.success || !result.data) return [];
    return result.data;
  } catch (err) {
    // A registry read failure must never break the admin shell.
    logger.debug("[widgets] discovery registry read failed", err);
    return [];
  }
}

/**
 * Current widget discovery for one tenant. Cached for 60 s; a tenant whose
 * scanner has no widgets pays only a Set diff.
 */
export async function getWidgetDiscovery(tenantId: string): Promise<WidgetDiscovery> {
  const now = Date.now();
  const cached = discoveryCache.get(tenantId);
  if (cached && now < cached.expiresAt) return cached.value;

  await widgetRegistryService.initialize();
  const discovered = [...(await widgetRegistryService.getAllWidgets()).keys()].sort();

  const rows = await readRegisteredWidgets();
  const registeredNames = rows
    .map((row) => row.name)
    .filter((name): name is string => typeof name === "string");
  const registeredSet = new Set(registeredNames);
  const activeSet = new Set(
    rows
      .filter((row) => row.isActive === true)
      .map((row) => row.name)
      .filter(Boolean),
  );

  const value: WidgetDiscovery = {
    pending: diffWidgetNames(discovered, registeredNames),
    inactive: discovered.filter((name) => registeredSet.has(name) && !activeSet.has(name)),
    discovered,
  };
  discoveryCache.set(tenantId, { expiresAt: now + DISCOVERY_TTL_MS, value });
  return value;
}

/**
 * Register every discovered-but-missing widget (inactive), then activate every
 * pending/inactive widget. Idempotent: a second call enables nothing new.
 *
 * The caller must be an administrator — this is a registry mutation.
 */
export async function enableAvailableWidgets(tenantId: string): Promise<{ enabled: string[] }> {
  const discovery = await getWidgetDiscovery(tenantId);

  for (const name of discovery.pending) {
    const created = await dbAdapter.system.widgets.register({
      name,
      isActive: false,
      dependencies: [],
      instances: {},
    });
    if (!created.success) {
      logger.warn(`[widgets] Failed to register discovered widget "${name}"`);
    }
  }

  const rows = await readRegisteredWidgets();
  const target = new Set([...discovery.pending, ...discovery.inactive]);
  const enabled: string[] = [];

  for (const row of rows) {
    if (!row.name || !target.has(row.name) || row.isActive === true) continue;
    const result = await dbAdapter.system.widgets.activate(row._id as DatabaseId);
    if (result.success) enabled.push(row.name);
    else logger.warn(`[widgets] Failed to activate widget "${row.name}"`);
  }

  clearWidgetDiscoveryCache();
  return { enabled };
}
