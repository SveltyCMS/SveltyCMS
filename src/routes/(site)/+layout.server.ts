/**
 * @file src/routes/(site)/+layout.server.ts
 * @description Shared server data for the optional SvelteKit site starter.
 */

import { getPublicSettingSync, loadSettingsCache } from "@src/services/core/settings-service";
import { isSiteStarterEnabled } from "@src/services/site/site-config.server";
import { previewService } from "@src/services/content/preview-service";
import { pluginRegistry } from "@src/plugins/registry";
import { resolvePluginTenantKey } from "@src/plugins/tenant-key";
import { adminThemeService } from "@src/services/core/admin-theme-service";
import { logger } from "@utils/logger";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ url, cookies, locals }) => {
  // Settings loads (root layout, this layout, the page loader) run concurrently
  // in SvelteKit. Preview token validation reads PREVIEW_SECRET synchronously,
  // so make sure the shared settings cache has been populated first — otherwise
  // a cold cache rejects a freshly minted token and the preview page renders
  // without the bridge or the framing allowance.
  try {
    await loadSettingsCache(locals.tenantId ? String(locals.tenantId) : undefined);
  } catch (err) {
    logger.debug("[site] settings cache unavailable for preview validation", err);
  }

  if (!isSiteStarterEnabled()) {
    return { siteStarterEnabled: false };
  }

  // Draft preview mode must be backed by a valid HMAC-signed preview_token
  // (from query or HttpOnly cms_preview_token cookie). Never honor the
  // unsigned cms_draft_mode=true / cms_preview_entry cookies on their own.
  const candidateToken =
    url.searchParams.get("preview_token") || cookies.get("cms_preview_token") || "";
  const validated = candidateToken
    ? previewService.validateToken(candidateToken, undefined, url.hostname)
    : null;
  const isDraft = Boolean(validated?.valid);
  const previewParentOrigin = isDraft ? validated?.parentOrigin || url.origin : undefined;
  if (isDraft) {
    const previewLocals = locals as {
      allowSameOriginPreviewFrame?: boolean;
      previewFrameAncestor?: string;
    };
    if (previewParentOrigin && previewParentOrigin !== url.origin) {
      // Cross-origin preview target: the signed CMS origin is the only
      // ancestor allowed to frame this page (CSP frame-ancestors).
      previewLocals.previewFrameAncestor = previewParentOrigin;
    } else {
      previewLocals.allowSameOriginPreviewFrame = true;
    }
  }
  const previewEntryId: string | undefined = validated?.valid ? validated.entryId : undefined;

  const contentLanguage =
    url.searchParams.get("lang") || getPublicSettingSync("DEFAULT_CONTENT_LANGUAGE") || "en";

  // Analytics extension: public identifiers only (provider, measurement id or
  // domain). The client loader still waits for cookie consent before it injects
  // anything. A disabled plugin exposes nothing.
  let analytics: { provider: string; measurementId: string; domain: string } | null = null;
  try {
    const tenantKey = resolvePluginTenantKey(locals.tenantId);
    const state = await pluginRegistry.getPluginState("analytics", tenantKey);
    if (state?.enabled) {
      const settings = await pluginRegistry.getPluginSettings("analytics", tenantKey);
      analytics = {
        provider: String(settings?.provider ?? "ga4"),
        measurementId: String(settings?.measurementId ?? ""),
        domain: String(settings?.domain ?? ""),
      };
    }
  } catch (err) {
    logger.debug("[site] analytics settings unavailable", err);
  }

  // Share the active workspace theme (Colorful Default, Monochrome, or any
  // custom/marketplace theme) with the optional site starter.
  let activeTheme: {
    themeName: string;
    density: "compact" | "cozy" | "spacious";
    variant: "flat" | "bordered" | "elevated";
    customCss?: string;
  } = { themeName: "default", density: "cozy", variant: "bordered" };
  try {
    const stored = await adminThemeService.getAdminTheme(locals.tenantId ?? undefined);
    if (stored) {
      activeTheme = {
        themeName: stored.themeName || "default",
        density: stored.density || "cozy",
        variant: stored.variant || "bordered",
        customCss: stored.customCss || undefined,
      };
    }
  } catch (err) {
    logger.debug("[site] active theme unavailable, using default", err);
  }

  return {
    siteStarterEnabled: true,
    siteName: getPublicSettingSync("SITE_NAME") || "SveltyCMS",
    isPreview: isDraft,
    isDraft,
    contentLanguage,
    previewEntryId,
    previewParentOrigin,
    analytics,
    activeTheme,
    signedIn: Boolean(locals.user && !(locals.user as { isAnonymous?: boolean }).isAnonymous),
  };
};
