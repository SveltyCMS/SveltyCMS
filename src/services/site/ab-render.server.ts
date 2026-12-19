/**
 * @file src/services/site/ab-render.server.ts
 * @description Server bridge from the A/B Testing plugin into the public site
 * render path.
 *
 * Resolves the active variant for a page's placement after consent, checks the
 * variant payload against the site block model, and sanitizes rich-text bodies
 * before they reach the renderer's `{@html}` sink. Every inert path (plugin
 * off, no consent, preview/draft/signed-in, no active placement) returns null
 * without minting a cookie, setting a cache header or adding a database query,
 * so a page without an experiment renders exactly as before.
 *
 * Features:
 * - Anonymous `ab-visitor` cookie minted only when a variant actually resolves
 * - Preview / draft / signed-in guard (never experiment on editor traffic)
 * - Shape-checked block override; metadata-only when the payload differs
 * - Rich-text bodies sanitized through the shared parser-based allowlist
 */

import type { Cookies } from "@sveltejs/kit";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import type { RenderVariantResult } from "@src/plugins/ab-testing/index.server";
import { sanitizeHtml } from "@src/utils/sanitize-html.server";
import { lazyModule } from "@utils/lazy-module";
import { logger } from "@utils/logger";
import type { SiteAbVariant, SiteContentBlock, SitePageContent } from "./types";

const loadAbTestingPlugin = /* @__PURE__ */ lazyModule(
  () => import("@src/plugins/ab-testing/index.server"),
);

/** Pseudonymous visitor cookie shared with the plugin's assignment route. */
const AB_VISITOR_COOKIE = "ab-visitor";
const VISITOR_MAX_AGE = 60 * 60 * 24 * 30;
const MAX_VISITOR_ID_LENGTH = 128;
const BLOCK_TYPES: ReadonlySet<SiteContentBlock["type"]> = new Set([
  "hero",
  "section",
  "richtext",
  "cta",
]);

/** Preview, draft and signed-in requests must never resolve an experiment. */
export function shouldResolveAbVariant(flags: {
  isPreview: boolean;
  isDraft: boolean;
  signedIn: boolean;
}): boolean {
  return !flags.isPreview && !flags.isDraft && !flags.signedIn;
}

function pickString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function toSafeBlock(value: unknown): SiteContentBlock | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const type = record.type;
  if (typeof type !== "string" || !BLOCK_TYPES.has(type as SiteContentBlock["type"])) return null;

  const block: SiteContentBlock = { type: type as SiteContentBlock["type"] };
  const heading = pickString(record.heading);
  if (heading !== undefined) block.heading = heading;
  const subheading = pickString(record.subheading);
  if (subheading !== undefined) block.subheading = subheading;
  const body = pickString(record.body);
  if (body !== undefined) block.body = type === "richtext" ? sanitizeHtml(body) : body;
  const ctaText = pickString(record.ctaText);
  if (ctaText !== undefined) block.ctaText = ctaText;
  const ctaHref = pickString(record.ctaHref);
  if (ctaHref !== undefined) block.ctaHref = ctaHref;
  return block;
}

/** Accept `{ blocks: [...] }` or a bare block array; null when neither matches. */
function extractBlocks(content: unknown): SiteContentBlock[] | null {
  if (!content || typeof content !== "object") return null;
  const list = Array.isArray(content)
    ? content
    : Array.isArray((content as Record<string, unknown>).blocks)
      ? ((content as Record<string, unknown>).blocks as unknown[])
      : null;
  if (!list) return null;

  const blocks: SiteContentBlock[] = [];
  for (const entry of list) {
    const block = toSafeBlock(entry);
    if (block) blocks.push(block);
  }
  return blocks.length > 0 ? blocks : null;
}

/**
 * Map the resolved variant into render data. The variant's opaque `content` is
 * used only when it matches the site block model; otherwise the variant
 * metadata is exposed alone, so a mismatched payload never blanks or breaks the
 * page.
 */
export function toSiteAbVariant(result: RenderVariantResult, placement?: string): SiteAbVariant {
  const variant: SiteAbVariant = {
    experimentId: result.experimentId,
    variantId: result.variantId,
    goal: result.goal,
  };
  if (placement) variant.placement = placement;
  const blocks = extractBlocks(result.variant.content);
  if (blocks) variant.content = { blocks } satisfies SitePageContent;
  return variant;
}

export interface SiteAbLoadInput {
  tenantId?: string | null;
  /** Placement key — the page slug (`home`, `about`, …), matching the plugin. */
  placement: string;
  isPreview: boolean;
  isDraft: boolean;
  signedIn: boolean;
  cookies: Cookies;
  url: URL;
  setHeaders?: (headers: Record<string, string>) => void;
}

/**
 * Resolve the A/B variant for a public page. Returns null on every inert path
 * and only mints the visitor cookie / private cache header when a variant is
 * actually served.
 */
export async function loadSiteAbVariant(input: SiteAbLoadInput): Promise<SiteAbVariant | null> {
  if (!input.placement) return null;
  if (!shouldResolveAbVariant(input)) return null;

  const tenantId = String(input.tenantId ?? "default");
  const existing = input.cookies.get(AB_VISITOR_COOKIE);
  const visitorId = existing ? existing.slice(0, MAX_VISITOR_ID_LENGTH) : crypto.randomUUID();

  let result: RenderVariantResult | null;
  try {
    const { resolveRenderVariant } = await loadAbTestingPlugin();
    result = await resolveRenderVariant({
      tenantId,
      placement: input.placement,
      visitorId,
      cookies: input.cookies,
    });
  } catch (err) {
    logger.debug("[Site] A/B variant resolution failed; rendering the default page", { err });
    return null;
  }
  if (!result) return null;

  if (!existing) {
    input.cookies.set(AB_VISITOR_COOKIE, visitorId, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: isSecureCookieContext(input.url.protocol, input.url.hostname),
      maxAge: VISITOR_MAX_AGE,
    });
  }
  input.setHeaders?.({ "cache-control": "private, no-store" });
  return toSiteAbVariant(result, input.placement);
}
