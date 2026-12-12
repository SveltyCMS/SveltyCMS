/**
 * @file tests/unit/plugins/ab-testing-render.test.ts
 * @description A/B Testing plugin — public render-path variant resolution.
 *
 * Exercises `resolveRenderVariant` (enablement → consent → cached placement
 * load → sticky assignment) and the site loader bridge
 * (`loadSiteAbVariant` / `shouldResolveAbVariant`). The database boundary and
 * the plugin-state/settings boundary are mocked; the plugin's own assignment
 * and registry logic runs for real.
 *
 * ### Features:
 * - Disabled plugin and absent consent short-circuit before any DB lookup
 * - Preview / draft / signed-in loads never resolve a variant
 * - Per-tenant isolation and deterministic per-visitor assignment
 * - Idle placement made DB-free once the tenant is loaded (cached ensure)
 * - Variant payload sanitized and shape-checked before rendering
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  pluginGet: vi.fn(),
  getPluginState: vi.fn(),
  getDecryptedSettings: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: null,
  getDb: mocks.getDb,
}));

vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: {
    get: mocks.pluginGet,
    getPluginState: mocks.getPluginState,
    getDecryptedSettings: mocks.getDecryptedSettings,
  },
}));

import { resolveRenderVariant } from "@src/plugins/ab-testing/index.server";
import {
  loadSiteAbVariant,
  shouldResolveAbVariant,
  toSiteAbVariant,
} from "@src/services/site/ab-render.server";

interface ExperimentRow {
  _id: string;
  tenantId: string;
  status: string;
  placements: string[];
  goal: string;
  windowDays: number;
  variants: { id: string; label: string; weight: number; content?: unknown }[];
}

function experimentRow(input: { _id: string; tenantId: string; content?: unknown }): ExperimentRow {
  return {
    _id: input._id,
    tenantId: input.tenantId,
    status: "active",
    placements: ["home"],
    goal: "signup",
    windowDays: 7,
    variants: [
      { id: "control", label: "Control", weight: 50, content: input.content },
      { id: "variant", label: "Variant", weight: 50 },
    ],
  };
}

/** DB stub scoped by the filter's tenantId, so tenant isolation is real. */
function fakeDbByTenant(rowsByTenant: Record<string, ExperimentRow[]>) {
  return {
    crud: {
      findMany: vi.fn(
        async (
          _collection: string,
          filter: { tenantId: string },
        ): Promise<{ success: boolean; data: ExperimentRow[] }> => ({
          success: true,
          data: rowsByTenant[filter.tenantId] ?? [],
        }),
      ),
    },
  };
}

function cookiesWith(map: Record<string, string | undefined> = {}) {
  return {
    get: (name: string) => map[name],
    set: vi.fn(),
  };
}

const CONSENT = { "ab-consent": "yes" };

describe("ab-testing render variant", () => {
  beforeEach(() => {
    mocks.getDb.mockReset();
    mocks.pluginGet.mockReset();
    mocks.getPluginState.mockReset();
    mocks.getDecryptedSettings.mockReset();

    mocks.pluginGet.mockReturnValue({ metadata: { id: "ab-testing", enabled: true } });
    mocks.getPluginState.mockResolvedValue({ enabled: true });
    mocks.getDecryptedSettings.mockResolvedValue({ consentCookieName: "ab-consent" });
  });

  it("returns null when the plugin is disabled for the tenant", async () => {
    mocks.getPluginState.mockResolvedValue({ enabled: false });
    mocks.getDb.mockReturnValue(fakeDbByTenant({}));

    const result = await resolveRenderVariant({
      tenantId: "tenant-disabled",
      placement: "home",
      visitorId: "visitor-1",
      cookies: cookiesWith(CONSENT),
    });

    expect(result).toBeNull();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("returns null when consent is absent", async () => {
    mocks.getDb.mockReturnValue(fakeDbByTenant({}));

    const result = await resolveRenderVariant({
      tenantId: "tenant-consent",
      placement: "home",
      visitorId: "visitor-1",
      cookies: cookiesWith({}),
    });

    expect(result).toBeNull();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("never resolves a variant for preview, draft or signed-in requests", async () => {
    expect(shouldResolveAbVariant({ isPreview: true, isDraft: false, signedIn: false })).toBe(
      false,
    );
    expect(shouldResolveAbVariant({ isPreview: false, isDraft: true, signedIn: false })).toBe(
      false,
    );
    expect(shouldResolveAbVariant({ isPreview: false, isDraft: false, signedIn: true })).toBe(
      false,
    );
    expect(shouldResolveAbVariant({ isPreview: false, isDraft: false, signedIn: false })).toBe(
      true,
    );

    mocks.getDb.mockReturnValue(fakeDbByTenant({}));
    const cookies = cookiesWith(CONSENT);
    const setHeaders = vi.fn();

    for (const flags of [
      { isPreview: true, isDraft: false, signedIn: false },
      { isPreview: false, isDraft: true, signedIn: false },
      { isPreview: false, isDraft: false, signedIn: true },
    ]) {
      const variant = await loadSiteAbVariant({
        tenantId: "tenant-guard",
        placement: "home",
        ...flags,
        cookies: cookies as never,
        url: new URL("https://example.com/"),
        setHeaders,
      });
      expect(variant).toBeNull();
    }

    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(cookies.set).not.toHaveBeenCalled();
    expect(setHeaders).not.toHaveBeenCalled();
  });

  it("never resolves tenant A's experiment for tenant B", async () => {
    const row = experimentRow({ _id: "exp-a", tenantId: "tenant-a" });
    mocks.getDb.mockReturnValue(fakeDbByTenant({ "tenant-a": [row] }));
    const cookies = cookiesWith(CONSENT);

    const forA = await resolveRenderVariant({
      tenantId: "tenant-a",
      placement: "home",
      visitorId: "visitor-42",
      cookies,
    });
    const forB = await resolveRenderVariant({
      tenantId: "tenant-b",
      placement: "home",
      visitorId: "visitor-42",
      cookies,
    });

    expect(forA?.experimentId).toBe("exp-a");
    expect(forB).toBeNull();
  });

  it("assigns the same variant to the same visitor across calls", async () => {
    const row = experimentRow({ _id: "exp-det", tenantId: "tenant-det" });
    mocks.getDb.mockReturnValue(fakeDbByTenant({ "tenant-det": [row] }));
    const cookies = cookiesWith(CONSENT);

    const first = await resolveRenderVariant({
      tenantId: "tenant-det",
      placement: "home",
      visitorId: "stable-visitor",
      cookies,
    });
    const second = await resolveRenderVariant({
      tenantId: "tenant-det",
      placement: "home",
      visitorId: "stable-visitor",
      cookies,
    });

    expect(first).not.toBeNull();
    expect(second?.experimentId).toBe(first?.experimentId);
    expect(second?.variantId).toBe(first?.variantId);
  });

  it("performs no database lookup on an idle placement once the tenant is loaded", async () => {
    const db = fakeDbByTenant({ "tenant-idle": [] });
    mocks.getDb.mockReturnValue(db);
    const input = {
      tenantId: "tenant-idle",
      placement: "home",
      visitorId: "visitor-idle",
      cookies: cookiesWith(CONSENT),
    };

    expect(await resolveRenderVariant(input)).toBeNull();
    expect(db.crud.findMany).toHaveBeenCalledTimes(1);

    // The registered ensure call is cached per tenant: an idle placement now
    // resolves from the in-memory registry with no further query.
    expect(await resolveRenderVariant(input)).toBeNull();
    expect(db.crud.findMany).toHaveBeenCalledTimes(1);
  });

  it("sanitizes richtext bodies and exposes metadata only on a shape mismatch", () => {
    const rendered = toSiteAbVariant({
      experimentId: "exp-1",
      variantId: "v1",
      goal: "signup",
      variant: {
        id: "v1",
        label: "Variant",
        weight: 100,
        content: {
          blocks: [{ type: "richtext", body: "<p>Hi</p><script>alert(1)</script>" }],
        },
      },
    });
    expect(rendered.content?.blocks?.[0]?.body).toContain("<p>Hi</p>");
    expect(rendered.content?.blocks?.[0]?.body).not.toContain("<script>");

    const mismatched = toSiteAbVariant({
      experimentId: "exp-2",
      variantId: "v2",
      goal: "signup",
      variant: { id: "v2", label: "Variant", weight: 100, content: "plain string" },
    });
    expect(mismatched.variantId).toBe("v2");
    expect(mismatched.content).toBeUndefined();
  });
});
