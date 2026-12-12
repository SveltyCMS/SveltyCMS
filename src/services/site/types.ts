/**
 * @file src/services/site/types.ts
 * @description Type definitions for the optional SvelteKit site starter frontend.
 */

export type SitePageType = "static" | "template";
export type SitePageTemplate = "homepage" | "default" | "search" | "product-detail";

/** JSON block stored in the `content` field (svedit-ready structure). */
export interface SiteContentBlock {
  type: "hero" | "section" | "richtext" | "cta";
  heading?: string;
  subheading?: string;
  body?: string;
  ctaText?: string;
  ctaHref?: string;
}

export interface SitePageContent {
  blocks?: SiteContentBlock[];
}

export interface SitePage {
  _id?: string;
  title?: string | Record<string, string>;
  slug?: string;
  pageType?: SitePageType;
  template?: SitePageTemplate;
  heroHeading?: string | Record<string, string>;
  heroSubheading?: string | Record<string, string>;
  body?: string | Record<string, string>;
  ctaText?: string | Record<string, string>;
  ctaHref?: string;
  content?: SitePageContent | string;
  status?: string;
  seo?: Record<string, unknown>;
}

/**
 * A/B variant resolved server-side for the site starter.
 *
 * `content` is present only when the experiment's opaque `content` payload
 * matched the site block model (`{ blocks: [...] }` or a bare block array) and
 * every rich-text body was sanitized. A mismatched payload exposes the variant
 * metadata alone so the page keeps rendering the default content.
 */
export interface SiteAbVariant {
  /**
   * Placement key the loader resolved this variant for (the page slug). The
   * client exposure beacon posts it back so the assign route re-resolves the
   * same placement. Absent on manually constructed metadata-only variants.
   */
  placement?: string;
  experimentId: string;
  variantId: string;
  goal: string;
  content?: SitePageContent;
}

export interface SiteLayoutData {
  siteName: string;
  isPreview: boolean;
  isDraft: boolean;
  contentLanguage: string;
  siteStarterEnabled: boolean;
}
