/**
 * @file src/services/content/seo/sitemap-public.server.ts
 * @description Shared public-base resolution for crawler discovery documents.
 *
 * ### Features
 * - Reads the sitemap plugin's `frontendDomain` for the active tenant so a
 *   headless install never advertises its API host in sitemap, image/news
 *   sitemap, or `llms.txt` URLs
 * - Falls back to the request origin when the plugin has no domain configured
 */

import { pluginRegistry } from "@src/plugins/registry";
import { resolvePublicBase } from "./sitemap-plan.server";

/** Resolves the public site base for a tenant (plugin `frontendDomain`, else request origin). */
export async function resolvePublicBaseForTenant(
  tenantId: string | undefined,
  requestOrigin: string,
): Promise<string> {
  const state = await pluginRegistry.getPluginState("sitemap", tenantId || "default");
  const settings = (state?.settings ?? {}) as Record<string, unknown>;
  return resolvePublicBase(settings.frontendDomain, requestOrigin);
}
