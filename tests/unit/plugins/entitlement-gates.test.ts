/**
 * @file tests/unit/plugins/entitlement-gates.test.ts
 * @description Runtime coverage for the centralized entitlement gates used by
 * premium widgets and plugins (replacing direct license-manager checks).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const checkEntitlement = vi.hoisted(() => vi.fn());

vi.mock("@src/utils/entitlement-registry", () => ({ checkEntitlement }));
vi.mock("@src/paraglide/messages", () => ({
  widget_remoteVideo_description: () => "Remote Video",
  widget_seo_description: () => "SEO",
}));
vi.mock("@src/plugins/unified-data-hub/server/mcp-extension", () => ({
  registerMcpExtension: vi.fn(),
}));

import AIEnrichmentWidget from "@src/widgets/custom/ai-enrichment/index";
import GeolocationWidget from "@src/widgets/custom/geolocation/index";
import JsonEditorWidget from "@src/widgets/custom/json-editor/index";
import RemoteVideoWidget from "@src/widgets/custom/remote-video/index";
import SeoWidget from "@src/widgets/custom/seo/index";
import { isCommercePro } from "@src/plugins/commerce/pro";
import { beforeSave as pageSpeedBeforeSave } from "@src/plugins/pagespeed/index.server";
import smartImporterPlugin from "@src/plugins/smart-importer/index";
import { stripePlugin } from "@src/plugins/stripe/index";
import { webmcpPlugin } from "@src/plugins/webmcp/index";
import { hooks as udhHooks } from "@src/plugins/unified-data-hub/index.server";
import { actions as udhActions } from "@src/plugins/unified-data-hub/hub-page.server";

const widgetHooks = (widget: unknown) =>
  widget as { modifyRequest: (input: Record<string, unknown>) => Promise<unknown> };

describe("premium widget entitlement gates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    checkEntitlement.mockResolvedValue({ entitled: false });
  });

  it.each([
    ["AIEnrichment", AIEnrichmentWidget, "widget", "AIEnrichment"],
    ["geolocation", GeolocationWidget, "widget", "geolocation"],
    ["json-editor", JsonEditorWidget, "widget", "json-editor"],
  ])("%s rejects writes without an entitlement", async (_label, widget, type, id) => {
    await expect(
      widgetHooks(widget).modifyRequest({
        data: { get: () => ({ value: "x" }) },
        type: "POST",
      }),
    ).rejects.toThrow(/403 Forbidden/);
    expect(checkEntitlement).toHaveBeenCalledWith(type, id);
  });

  it("remote-video blocks premium platforms when unlicensed", async () => {
    const data = { get: () => ({ platform: "twitch" }), update: vi.fn() };
    await expect(
      widgetHooks(RemoteVideoWidget).modifyRequest({ data, type: "PATCH" }),
    ).rejects.toThrow(/Twitch and TikTok/);
    expect(checkEntitlement).toHaveBeenCalledWith("widget", "remote-video");
  });

  it("seo strips premium fields instead of throwing when unlicensed", async () => {
    const value = { en: { title: "Hello", robotsMeta: "noindex", ogTitle: "OG" } };
    const data = { get: () => value, update: vi.fn() };
    await expect(widgetHooks(SeoWidget).modifyRequest({ data, type: "POST" })).resolves.toBe(data);
    expect(checkEntitlement).toHaveBeenCalledWith("widget", "seo");
    expect(value.en).not.toHaveProperty("robotsMeta");
    expect(value.en).not.toHaveProperty("ogTitle");
  });
});

describe("premium plugin entitlement gates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    checkEntitlement.mockResolvedValue({ entitled: false });
  });

  it("commerce isCommercePro reflects the entitlement result", async () => {
    await expect(isCommercePro()).resolves.toBe(false);
    checkEntitlement.mockResolvedValueOnce({ entitled: true });
    await expect(isCommercePro()).resolves.toBe(true);
  });

  it("pagespeed gates bulk payloads behind the entitlement", async () => {
    await expect(
      pageSpeedBeforeSave({} as never, "pagespeed", { _pagespeedBulk: true }),
    ).rejects.toThrow(/premium license/i);
    expect(checkEntitlement).toHaveBeenCalledWith("plugin", "pagespeed");
  });

  it("smart-importer strips pro flags when unlicensed", async () => {
    const data: Record<string, unknown> = {
      title: "Post",
      _importerUseProPlatform: true,
      _importerUseProFeatures: true,
    };
    const result = (await (
      smartImporterPlugin as unknown as {
        hooks: { beforeSave: (c: unknown, col: string, d: unknown) => Promise<unknown> };
      }
    ).hooks.beforeSave({}, "posts", data)) as Record<string, unknown>;
    expect(result).toBe(data);
    expect(data).not.toHaveProperty("_importerUseProPlatform");
    expect(data).not.toHaveProperty("_importerUseProFeatures");
    expect(checkEntitlement).toHaveBeenCalledWith("plugin", "smart-importer");
  });

  it("stripe strips premium fields when unlicensed", async () => {
    const data: Record<string, unknown> = {
      _stripeSubscriptionPlan: "pro",
      _stripeInvoiceSettings: {},
      _stripeMultiCurrency: true,
      _stripeCustomTheme: {},
      _stripeAnalytics: true,
    };
    await (
      stripePlugin as unknown as {
        hooks: { beforeSave: (c: unknown, col: string, d: unknown) => Promise<unknown> };
      }
    ).hooks.beforeSave({ tenantId: "t1" }, "products", data);
    expect(data).toEqual({});
    expect(checkEntitlement).toHaveBeenCalledWith("plugin", "stripe");
  });

  it("webmcp fails closed when unlicensed", async () => {
    await expect(
      (
        webmcpPlugin as unknown as {
          hooks: { beforeSave: (c: unknown, col: string, d: unknown) => Promise<unknown> };
        }
      ).hooks.beforeSave({}, "posts", {}),
    ).rejects.toThrow(/Active license required/);
    expect(checkEntitlement).toHaveBeenCalledWith("plugin", "webmcp");
  });

  it("unified-data-hub blocks plugin-owned collections and actions when unlicensed", async () => {
    await expect(
      (
        udhHooks as {
          beforeSave: (c: unknown, col: string, d: unknown) => Promise<unknown>;
        }
      ).beforeSave({}, "plugin_unified-data-hub_connectors", {}),
    ).rejects.toThrow(/license or trial required/i);

    const result = await udhActions.listConnectors({
      locals: { user: { _id: "u1", role: "admin" }, roles: [], tenantId: "t1" },
    });
    expect(result).toMatchObject({ type: "failure", status: 403 });
    expect(checkEntitlement).toHaveBeenCalledWith("plugin", "unified-data-hub");
  });
});
