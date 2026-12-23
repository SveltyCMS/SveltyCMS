/**
 * @file tests/unit/setup/market.test.ts
 * @description Unit tests for first-run country suggestions.
 */

import {
  dbConfigForHint,
  legalPageBody,
  marketFromForm,
  suggestMarket,
  suggestTimezone,
} from "@src/services/setup/market";
import { describe, expect, it } from "vitest";

describe("suggestMarket", () => {
  it.each([
    {
      country: "de",
      content: "en",
      expected: {
        currency: "EUR",
        pricesIncludeTax: true,
        storeLanguage: "de",
        taxRate: 19,
        reducedRate: 7,
        legalTitle: "Impressum",
        legalSlug: "impressum",
      },
    },
    {
      country: "FR",
      content: "fr",
      expected: {
        currency: "EUR",
        storeLanguage: "en",
        taxRate: 20,
        reducedRate: 5.5,
        legalTitle: "Mentions légales",
        legalSlug: "mentions-legales",
      },
    },
    {
      country: "US",
      content: "en",
      expected: {
        currency: "USD",
        pricesIncludeTax: false,
        storeLanguage: "en",
        taxRate: null,
        reducedRate: null,
        legalTitle: "Legal notice",
      },
    },
  ])("fills a $country shop with $content copy", ({ country, content, expected }) => {
    expect(suggestMarket(country, content)).toMatchObject(expected);
  });

  it("leaves tax empty for a blank country and keeps the store language", () => {
    expect(suggestMarket("", "en")).toMatchObject({
      currency: "EUR",
      taxRate: null,
      storeLanguage: "en",
      legalTitle: "Legal notice",
    });
    expect(suggestMarket("", "de").storeLanguage).toBe("de");
  });
});

describe("marketFromForm", () => {
  it("keeps an edited rate and an English shop on a German country", () => {
    const market = marketFromForm({
      homeCountry: "de",
      currency: "eur",
      pricesIncludeTax: true,
      storeLanguage: "en",
      taxRate: "19",
      reducedRate: "",
      defaultContentLanguage: "de",
    });
    expect(market).toMatchObject({
      homeCountry: "DE",
      currency: "EUR",
      storeLanguage: "en",
      taxRate: 19,
      reducedRate: null,
      legalSlug: "impressum",
    });
  });

  it("normalizes currency casing and distinguishes a reduced rate of 0 from null", () => {
    expect(
      marketFromForm({ homeCountry: "de", currency: " usd ", taxRate: "19", reducedRate: "0" }),
    ).toMatchObject({
      currency: "USD",
      taxRate: 19,
      reducedRate: 0,
    });
    expect(
      marketFromForm({ homeCountry: "de", taxRate: "19", reducedRate: "" }).reducedRate,
    ).toBeNull();
  });

  it("keeps non-empty tax form values for an unknown country", () => {
    expect(marketFromForm({ homeCountry: "ZZ", taxRate: "25", reducedRate: "10" })).toMatchObject({
      homeCountry: "ZZ",
      currency: "EUR",
      taxRate: 25,
      reducedRate: 10,
      legalTitle: "Legal notice",
      legalSlug: "legal",
    });
  });
});

describe("legalPageBody", () => {
  it("embeds the company name with the matching language snippet", () => {
    const fr = legalPageBody("Acme", "FR");
    expect(fr).toContain("Acme");
    expect(fr).toContain("l'éditeur");

    const de = legalPageBody("Acme", "DE");
    expect(de).toContain("Acme");
    expect(de).toContain("Ersetzen Sie");
  });

  it("stays English when no country is set", () => {
    const body = legalPageBody("Acme", "");
    expect(body).toContain("Acme");
    expect(body).not.toContain("Ersetzen Sie");
    expect(body).not.toContain("l'éditeur");
  });
});

describe("dbConfigForHint", () => {
  it("maps the scaffold database flag onto wizard fields", () => {
    expect(dbConfigForHint("postgresql")).toEqual({
      type: "postgresql",
      host: "localhost",
      port: "5432",
      name: "sveltycms",
    });
    expect(dbConfigForHint("nope")).toBeNull();
  });
});

describe("suggestTimezone", () => {
  it.each([
    ["DE", "Europe/Berlin"],
    ["de", "Europe/Berlin"],
    ["AT", "Europe/Vienna"],
    ["GB", "Europe/London"],
    ["US", "America/New_York"],
    ["JP", "Asia/Tokyo"],
  ])("maps %s to %s", (country, zone) => {
    expect(suggestTimezone(country)).toBe(zone);
  });

  it.each(["ZZ", "", undefined])("returns null for %s", (country) => {
    expect(suggestTimezone(country)).toBeNull();
  });
});
