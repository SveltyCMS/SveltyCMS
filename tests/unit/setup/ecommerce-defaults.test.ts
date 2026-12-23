/**
 * @file tests/unit/setup/ecommerce-defaults.test.ts
 * @description Idempotent ecommerce tax and shipping seed.
 */

import { withSystemScope } from "@src/databases/system-tenant-scope";
import type { DatabaseAdapter } from "@src/databases/db-interface";
import { seedEcommerceDefaults, type EcommerceMarketSeed } from "@src/services/setup/seed";
import { describe, expect, it, vi } from "vitest";

type SeedRow = Record<string, unknown>;
/** A collection fixture is either rows (wrapped as a success envelope) or a read failure. */
type SeedFixture = SeedRow[] | { success: false; message: string };

/**
 * Minimal typed adapter double for the seed path. `findMany` mirrors the real
 * adapter result shape — `{ success: true, data: rows[collection] ?? [] }` — which
 * is what `listedSeedRows` unwraps; a `success: false` fixture is returned as-is.
 */
function createMockAdapter(rowsByCollection: Record<string, SeedFixture>) {
  return {
    crud: {
      findMany: vi.fn(async (collection: string) => {
        const fixture = rowsByCollection[collection] ?? [];
        return Array.isArray(fixture) ? { success: true, data: fixture } : fixture;
      }),
      insertMany: vi.fn().mockResolvedValue({ success: true }),
    },
  } as unknown as DatabaseAdapter;
}

/** Every `findMany` lookup must carry the branded seed scope (`withSystemScope("seed")`) + limit 1. */
function expectEveryFindManyScoped(adapter: DatabaseAdapter): void {
  const calls = vi.mocked(adapter.crud!.findMany).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call[2]).toEqual(expect.objectContaining({ ...withSystemScope("seed"), limit: 1 }));
  }
}

type MarketVariant =
  | {
      label: string;
      market?: EcommerceMarketSeed;
      seedsTax: true;
      taxRow: Record<string, unknown>;
    }
  | {
      label: string;
      market?: EcommerceMarketSeed;
      seedsTax: false;
      taxRow?: never;
    };

const MARKET_VARIANTS: MarketVariant[] = [
  {
    label: "defaults to Germany when no market is supplied",
    market: undefined,
    seedsTax: true,
    taxRow: { country: "DE", rate: 19, reducedRate: 7, label: "VAT" },
  },
  {
    label: "uses the wizard country and rates",
    market: { homeCountry: "fr", taxRate: 20, reducedRate: 5.5, label: "VAT" },
    seedsTax: true,
    taxRow: { country: "FR", rate: 20, reducedRate: 5.5, label: "VAT" },
  },
  {
    label: "skips tax when the country is blank",
    market: { homeCountry: "", taxRate: 20 },
    seedsTax: false,
  },
  {
    label: "skips tax when the rate is blank",
    market: { homeCountry: "de", taxRate: null },
    seedsTax: false,
  },
  {
    label: "keeps a reduced rate of 0 distinct from null",
    market: { homeCountry: "de", taxRate: 19, reducedRate: 0 },
    seedsTax: true,
    taxRow: { country: "DE", rate: 19, reducedRate: 0, label: "VAT" },
  },
];

describe("seedEcommerceDefaults", () => {
  it("inserts a worldwide zone and a DE VAT row when both collections are empty", async () => {
    const adapter = createMockAdapter({ shipping_zones: [], tax_rates: [] });

    await seedEcommerceDefaults(adapter, { tenantId: "shop" });

    expect(adapter.crud!.insertMany).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(adapter.crud!.insertMany).mock.calls;
    expect(calls[0]?.[0]).toBe("shipping_zones");
    expect(calls[0]?.[1]?.[0]).toMatchObject({
      name: "Worldwide",
      countries: "",
      method: "flat_rate",
      rate: 5,
      status: "publish",
      tenantId: "shop",
    });
    expect(calls[0]?.[1]?.[0]).not.toHaveProperty("freeThreshold");
    expect(calls[1]?.[0]).toBe("tax_rates");
    expect(calls[1]?.[1]?.[0]).toMatchObject({
      country: "DE",
      rate: 19,
      reducedRate: 7,
      label: "VAT",
      shippingTaxable: true,
      status: "publish",
      tenantId: "shop",
    });

    // Both lookups carry the branded seed scope and the tenant-scoped filter.
    expect(adapter.crud!.findMany).toHaveBeenNthCalledWith(
      1,
      "shipping_zones",
      { tenantId: "shop" },
      expect.objectContaining({ ...withSystemScope("seed"), limit: 1 }),
    );
    expect(adapter.crud!.findMany).toHaveBeenNthCalledWith(
      2,
      "tax_rates",
      { tenantId: "shop" },
      expect.objectContaining({ ...withSystemScope("seed"), limit: 1 }),
    );
  });

  it.each(MARKET_VARIANTS)("$label", async ({ market, seedsTax, taxRow }) => {
    const adapter = createMockAdapter({ shipping_zones: [], tax_rates: [] });

    await seedEcommerceDefaults(adapter, { market });

    const calls = vi.mocked(adapter.crud!.insertMany).mock.calls;
    const collections = calls.map((call) => call[0]);
    expect(collections).toContain("shipping_zones");
    if (seedsTax) {
      expect(collections).toContain("tax_rates");
      const taxCall = calls.find((call) => call[0] === "tax_rates");
      expect(taxCall?.[1]?.[0]).toMatchObject(taxRow);
    } else {
      expect(collections).not.toContain("tax_rates");
    }
    expectEveryFindManyScoped(adapter);
  });

  it("skips a seeded collection and still seeds the empty one", async () => {
    const adapter = createMockAdapter({
      shipping_zones: [{ name: "EU" }],
      tax_rates: [],
    });

    await seedEcommerceDefaults(adapter);

    expect(vi.mocked(adapter.crud!.insertMany).mock.calls.map((call) => call[0])).toEqual([
      "tax_rates",
    ]);
    expectEveryFindManyScoped(adapter);
  });

  it("inserts nothing when both collections already have rows", async () => {
    const adapter = createMockAdapter({
      shipping_zones: [{ name: "EU" }],
      tax_rates: [{ country: "DE" }],
    });

    await seedEcommerceDefaults(adapter);

    expect(adapter.crud!.insertMany).not.toHaveBeenCalled();
  });

  it("does not insert when the adapter cannot read a collection", async () => {
    const adapter = createMockAdapter({
      shipping_zones: { success: false, message: "missing" },
      tax_rates: { success: false, message: "missing" },
    });

    await seedEcommerceDefaults(adapter);

    expect(adapter.crud!.insertMany).not.toHaveBeenCalled();
  });

  it("no-ops when CRUD is unavailable", async () => {
    const adapter = {} as DatabaseAdapter;
    await expect(seedEcommerceDefaults(adapter)).resolves.toBeUndefined();
  });
});
