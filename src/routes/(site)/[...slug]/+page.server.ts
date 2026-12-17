/**
 * @file src/routes/(site)/[...slug]/+page.server.ts
 * @description Catch-all public page loader for the site starter.
 */

import { error, redirect } from "@sveltejs/kit";
import { dbAdapter } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { localizeSitePage, resolveSitePage } from "@src/services/site/page-resolver.server";
import { isSiteStarterEnabled, pathToPageSlug } from "@src/services/site/site-config.server";
import { loadSiteAbVariant } from "@src/services/site/ab-render.server";
import type { SiteAbVariant } from "@src/services/site/types";
import { getPublicSettingSync } from "@src/services/core/settings-service";
import { loadSeoHeadForPage } from "@src/services/content/seo/seo-head.server";
import type { SeoHeadResult } from "@src/services/content/seo/seo-head";
import { logger } from "@utils/logger";
import { isAdminAppPathname } from "@src/hooks/handle-request-classifier";
import { rethrow } from "@utils/error-handling";
import { applyPublicPageHeaders } from "@src/hooks/page-response-cache-policy";
import type { PageServerLoad } from "./$types";

interface SlugPageData {
  page: ReturnType<typeof localizeSitePage>;
  localized: ReturnType<typeof localizeSitePage>;
  editable: boolean | undefined;
  slug: string;
  abVariant: SiteAbVariant | null;
  seoHead?: SeoHeadResult;
}

export const load: PageServerLoad = async ({
  params,
  locals,
  parent,
  url,
  cookies,
  setHeaders,
}): Promise<SlugPageData> => {
  const requestedPath = `/${params.slug ?? ""}`.replace(/\/+$/, "");

  // Legacy admin alias: `/config/user` was the historical user-management URL.
  // Keep it as a deterministic redirect instead of letting it fall through to
  // the site loader, which bounced authenticated admins into the collection
  // builder via /login.
  if (requestedPath === "/config/user") {
    throw redirect(302, "/user");
  }

  // Reserved admin paths never render as site content: an unknown `/config/*`,
  // `/dashboard/*`, `/user/*`, … URL is a stale admin bookmark, not a page.
  if (isAdminAppPathname(requestedPath)) {
    throw error(404, `Page not found: ${requestedPath}`);
  }

  const slugPath = params.slug || "";
  const pathname = `/${slugPath}`;

  if (!isSiteStarterEnabled()) {
    // No public site on this install: an anonymous visitor belongs on the login
    // screen. But a signed-in editor who mistypes a URL deserves a real 404 —
    // bouncing them through /login silently delivered the Collection Builder
    // instead of an error page (SV-087).
    if (!locals.user || (locals.user as { isAnonymous?: boolean }).isAnonymous) {
      throw redirect(302, "/login");
    }
    throw error(404, `Page not found: ${pathToPageSlug(pathname)}`);
  }

  const parentData = await parent();
  const { tenantId } = locals as { tenantId?: string };
  const lang = parentData.contentLanguage || "en";

  const page = await resolveSitePage({
    pathname,
    tenantId,
    draft: parentData.isDraft,
    entryId: parentData.isDraft ? parentData.previewEntryId : undefined,
    user: locals.user,
  });

  if (!page) {
    throw error(404, `Page not found: ${pathToPageSlug(pathname)}`);
  }

  if (page.status && page.status !== "publish" && !parentData.isDraft) {
    throw error(404, "Page not found");
  }

  // A/B variant keyed by the page slug. Inert unless the plugin is enabled,
  // consent is granted and an active experiment targets this page.
  const abVariant = await loadSiteAbVariant({
    tenantId,
    placement: pathToPageSlug(pathname),
    isPreview: Boolean(parentData.isPreview),
    isDraft: Boolean(parentData.isDraft),
    signedIn: Boolean(parentData.signedIn),
    cookies,
    url,
    setHeaders,
  });

  // SEO head metadata from the SEO widget's stored data (media IDs resolved).
  let seoHead: Awaited<ReturnType<typeof loadSeoHeadForPage>> | undefined;
  try {
    if (dbAdapter) {
      const cms = new LocalCMS(dbAdapter, { tenantId: tenantId ?? undefined });
      const defaultLang = getPublicSettingSync("DEFAULT_CONTENT_LANGUAGE") || "en";
      seoHead = await loadSeoHeadForPage({
        page,
        cms,
        url,
        lang,
        defaultLang,
        tenantId,
        siteName: parentData.siteName,
        noindex: parentData.isPreview || parentData.isDraft,
      });
    }
  } catch (err) {
    rethrow(err);
    logger.warn("[Site] SEO head assembly failed — rendering title-only head", { error: err });
  }

  applyPublicPageHeaders(setHeaders, {
    tenantId: tenantId ?? null,
    entryId: page._id ?? null,
    isDraft: Boolean(parentData.isDraft),
    signedIn: Boolean(parentData.signedIn),
    hasAbVariant: Boolean(abVariant),
  });

  return {
    page,
    localized: localizeSitePage(page, lang),
    editable: parentData.isPreview,
    slug: pathToPageSlug(pathname),
    abVariant,
    seoHead,
  };
};
