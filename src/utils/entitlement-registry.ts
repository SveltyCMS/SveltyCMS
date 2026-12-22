/**
 * @file src/utils/entitlement-registry.ts
 * @description Central registry and helpers for marketplace license/entitlement gates.
 *
 * Every gated plugin, widget, theme, and dashboard widget is declared here so the
 * license boundary has one source of truth. `tests/unit/security/entitlement-registry.test.ts`
 * fails when a literal `checkExtensionLicense`/`checkEntitlement`/`requireEntitlement`
 * call or a `DASHBOARD_ENDPOINT_LICENSE` widget id is missing from the registry.
 *
 * Features:
 * - Central `EXTENSION_ENTITLEMENTS` catalog with tier, description, and surfaces
 * - O(1) lookup helpers (`getEntitlement`, `getEntitlementKey`, `isEntitlementRegistered`)
 * - Shared entitlement semantics (`isEntitled`: active trial or paid license)
 * - Wrapper (`checkEntitlement`) over `checkExtensionLicense`
 * - Fail-closed request guard (`requireEntitlement`) raising 403 `LICENSE_REQUIRED`
 */

import { checkExtensionLicense, type LicenseStatus } from "@src/utils/license-manager";
import { isAppError, raise } from "@utils/error-handling";
import { logger } from "@utils/logger";

export type ExtensionType = "widget" | "plugin" | "theme" | "dashboard";

export type EntitlementTier = "freemium" | "premium";

export interface EntitlementDefinition {
  readonly type: ExtensionType;
  readonly id: string;
  readonly tier?: EntitlementTier;
  readonly description: string;
  readonly surfaces?: readonly string[];
}

export const EXTENSION_ENTITLEMENTS: readonly EntitlementDefinition[] = [
  // ── Plugins ─────────────────────────────────────────────────────────────
  {
    type: "plugin",
    id: "pagespeed",
    tier: "freemium",
    description:
      "PageSpeed Insights: single-page analysis is free; bulk, scheduled, and historical tracking require a license or trial.",
    surfaces: ["src/plugins/pagespeed/index.server.ts"],
  },
  {
    type: "plugin",
    id: "webmcp",
    tier: "premium",
    description:
      "Headless WebMCP server gateway: all MCP and OAuth operations require an active license.",
    surfaces: [
      "src/plugins/webmcp/index.ts",
      "src/plugins/webmcp/mcp-routes.server.ts",
      "src/plugins/webmcp/oauth-routes.server.ts",
    ],
  },
  {
    type: "plugin",
    id: "stripe",
    tier: "freemium",
    description:
      "Stripe payments: one-time payments stay free; subscriptions, invoices, multi-currency, custom themes, and analytics require a license or trial.",
    surfaces: ["src/plugins/stripe/index.ts"],
  },
  {
    type: "plugin",
    id: "commerce",
    tier: "freemium",
    description:
      "Commerce Pro: gift cards, bundles, subscriptions, and custom checkout panes require a license or trial; basic cart/checkout stays free.",
    surfaces: ["src/plugins/commerce/pro.ts"],
  },
  {
    type: "plugin",
    id: "shipping-live",
    tier: "premium",
    description:
      "Live UPS/FedEx/DHL shipping quotes; unlicensed installs keep table shipping zones.",
    surfaces: ["src/plugins/shipping-live/providers.ts", "src/plugins/commerce/fulfillment.ts"],
  },
  {
    type: "plugin",
    id: "taxjar",
    tier: "premium",
    description: "Live TaxJar tax quotes; unlicensed installs keep table tax rates.",
    surfaces: ["src/plugins/taxjar/provider.ts", "src/plugins/commerce/fulfillment.ts"],
  },
  {
    type: "plugin",
    id: "unified-data-hub",
    tier: "freemium",
    description:
      "Unified Data Hub: connector and federation operations require a license or trial; the community tier caps connectors and virtual collections without a paid license.",
    surfaces: [
      "src/plugins/unified-data-hub/index.server.ts",
      "src/plugins/unified-data-hub/hub-page.server.ts",
      "src/plugins/unified-data-hub/server/cross-source-alpha.ts",
      "src/plugins/unified-data-hub/server/tier-limits.ts",
      "src/plugins/unified-data-hub/server/virtual-query-engine.ts",
      "src/plugins/unified-data-hub/server/virtual-write-engine.ts",
    ],
  },
  {
    type: "plugin",
    id: "editable-website",
    tier: "freemium",
    description:
      "Editable Website live preview bridge APIs require a license or trial; CMS form editing stays free.",
    surfaces: [
      "src/plugins/editable-website/license-gate.server.ts",
      "src/plugins/editable-website/license-gate.ts",
    ],
  },
  {
    type: "plugin",
    id: "smart-importer",
    tier: "freemium",
    description:
      "Smart Importer: Pro platform flags and features are stripped without a license or trial; free import continues.",
    surfaces: ["src/plugins/smart-importer/index.ts"],
  },

  // ── Widgets ─────────────────────────────────────────────────────────────
  {
    type: "widget",
    id: "seo",
    tier: "freemium",
    description:
      "SEO widget: premium fields and IndexNow publish pings require a license or trial; basic title/description/focus keyword stay free.",
    surfaces: ["src/widgets/custom/seo/index.ts", "src/services/content/seo/indexnow.server.ts"],
  },
  {
    type: "widget",
    id: "AIEnrichment",
    tier: "premium",
    description: "AI Enrichment widget saves require a license or trial.",
    surfaces: ["src/widgets/custom/ai-enrichment/index.ts"],
  },
  {
    type: "widget",
    id: "geolocation",
    tier: "premium",
    description: "Geolocation widget saves require a license or trial.",
    surfaces: ["src/widgets/custom/geolocation/index.ts"],
  },
  {
    type: "widget",
    id: "json-editor",
    tier: "premium",
    description: "JSON Editor widget saves require a license or trial.",
    surfaces: ["src/widgets/custom/json-editor/index.ts"],
  },
  {
    type: "widget",
    id: "remote-video",
    tier: "freemium",
    description:
      "Remote Video: YouTube and Vimeo stay free; Twitch/TikTok embedding and enriched metadata require a license or trial.",
    surfaces: ["src/widgets/custom/remote-video/index.ts"],
  },

  // ── Dashboard widgets ───────────────────────────────────────────────────
  {
    type: "dashboard",
    id: "audit-log",
    tier: "premium",
    description:
      "Audit Log dashboard endpoint (`/api/dashboard/audit`) requires an active license or trial.",
    surfaces: [
      "src/routes/api/[...path]/handlers/dashboard.ts",
      "src/routes/(app)/dashboard/widgets/audit-log/index.svelte",
    ],
  },
  {
    type: "dashboard",
    id: "logs",
    tier: "premium",
    description:
      "System Logs dashboard endpoint (`/api/dashboard/logs`) requires an active license or trial.",
    surfaces: [
      "src/routes/api/[...path]/handlers/dashboard.ts",
      "src/routes/(app)/dashboard/widgets/logs/index.svelte",
    ],
  },
  {
    type: "dashboard",
    id: "security",
    tier: "premium",
    description:
      "Security Monitor dashboard endpoint (`/api/dashboard/security`) requires an active license or trial.",
    surfaces: [
      "src/routes/api/[...path]/handlers/dashboard.ts",
      "src/routes/(app)/dashboard/widgets/security/index.svelte",
    ],
  },
  {
    type: "dashboard",
    id: "scim-status",
    tier: "premium",
    description:
      "SCIM Status dashboard endpoint (`/api/dashboard/scim`) requires an active license or trial.",
    surfaces: [
      "src/routes/api/[...path]/handlers/dashboard.ts",
      "src/routes/(app)/dashboard/widgets/scim-status/index.svelte",
    ],
  },
  {
    type: "dashboard",
    id: "cache-monitor",
    tier: "premium",
    description:
      "Cache Performance dashboard endpoint (`/api/dashboard/cache-metrics`) requires an active license or trial.",
    surfaces: [
      "src/routes/api/[...path]/handlers/dashboard.ts",
      "src/routes/(app)/dashboard/widgets/cache-monitor/index.svelte",
    ],
  },
  {
    type: "dashboard",
    id: "user-online",
    tier: "premium",
    description:
      "Online Users dashboard endpoint (`/api/dashboard/online-user`) requires an active license or trial.",
    surfaces: [
      "src/routes/api/[...path]/handlers/dashboard.ts",
      "src/routes/(app)/dashboard/widgets/user-online/index.svelte",
    ],
  },
  {
    type: "dashboard",
    id: "unified-metrics",
    tier: "premium",
    description:
      "Unified Metrics dashboard endpoint (`/api/dashboard/metrics`) requires an active license or trial.",
    surfaces: [
      "src/routes/api/[...path]/handlers/dashboard.ts",
      "src/routes/(app)/dashboard/widgets/unified-metrics/index.svelte",
    ],
  },
  {
    type: "dashboard",
    id: "commerce-orders",
    tier: "premium",
    description:
      "Commerce Orders dashboard endpoint (`/api/dashboard/commerce-orders`) requires an active license or trial.",
    surfaces: [
      "src/routes/api/[...path]/handlers/dashboard.ts",
      "src/routes/(app)/dashboard/widgets/commerce-orders/index.svelte",
    ],
  },
  {
    type: "dashboard",
    id: "commerce-inventory",
    tier: "premium",
    description:
      "Commerce Inventory dashboard endpoint (`/api/dashboard/commerce-inventory`) requires an active license or trial.",
    surfaces: [
      "src/routes/api/[...path]/handlers/dashboard.ts",
      "src/routes/(app)/dashboard/widgets/commerce-inventory/index.svelte",
    ],
  },
  {
    type: "dashboard",
    id: "database-pool-diagnostics",
    tier: "freemium",
    description:
      "Database Pool Diagnostics dashboard widget: live status stays available; premium features are gated client-side through license status.",
    surfaces: ["src/routes/(app)/dashboard/widgets/database-pool-diagnostics/index.svelte"],
  },
  {
    type: "dashboard",
    id: "performance",
    tier: "premium",
    description: "Performance Monitor dashboard widget consults the shared license status.",
    surfaces: ["src/routes/(app)/dashboard/widgets/performance/index.svelte"],
  },
];

const entitlementsByKey: ReadonlyMap<string, EntitlementDefinition> = new Map(
  EXTENSION_ENTITLEMENTS.map((entry) => [getEntitlementKey(entry.type, entry.id), entry]),
);

export function getEntitlementKey(type: ExtensionType, id: string): string {
  return `${type}:${id}`;
}

export function getEntitlement(type: ExtensionType, id: string): EntitlementDefinition | undefined {
  return entitlementsByKey.get(getEntitlementKey(type, id));
}

export function isEntitlementRegistered(type: ExtensionType, id: string): boolean {
  return entitlementsByKey.has(getEntitlementKey(type, id));
}

/** Entitled when an active trial/license is reported or a paid license is present. */
export function isEntitled(
  status: { active?: boolean; hasLicense?: boolean } | null | undefined,
): boolean {
  return Boolean(status?.active || status?.hasLicense);
}

export async function checkEntitlement(
  type: ExtensionType,
  id: string,
): Promise<{ status: LicenseStatus; entitled: boolean }> {
  const status = await checkExtensionLicense(type, id);
  return { status, entitled: isEntitled(status) };
}

function defaultEntitlementMessage(type: ExtensionType, id: string): string {
  return `The "${id}" ${type} requires an active license or trial`;
}

/**
 * Raises 403 `LICENSE_REQUIRED` unless the extension has an active trial/license.
 * `AppError` failures from the license manager are rethrown unchanged.
 */
export async function requireEntitlement(
  type: ExtensionType,
  id: string,
  message?: string,
): Promise<LicenseStatus> {
  const denialMessage = message ?? defaultEntitlementMessage(type, id);
  const status = await checkExtensionLicense(type, id).catch((err: unknown) => {
    if (isAppError(err)) throw err;
    logger.warn(`[Entitlement] License check threw for ${getEntitlementKey(type, id)}:`, err);
    raise(403, denialMessage, "LICENSE_REQUIRED");
  });

  if (!isEntitled(status)) {
    logger.warn(
      `[Entitlement] License gate blocked ${getEntitlementKey(type, id)} (no active license/trial)`,
    );
    raise(403, denialMessage, "LICENSE_REQUIRED");
  }

  return status;
}
