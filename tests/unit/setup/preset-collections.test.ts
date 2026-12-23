/**
 * @file tests/unit/setup/preset-collections.test.ts
 * @description Unit & contract tests for setup presets, blueprint-to-schema compilation,
 * client/server metadata parity, widget catalog coverage, and live-data protection.
 *
 * Features:
 * - Verifies `PRESET_METADATA` (client) and `PRESETS` (server) stay in 1:1 lockstep (`SV-036`, `SV-038`)
 * - Verifies every field across every starter blueprint resolves to a valid core widget and complete config (`AUD-025`)
 * - Verifies revision history defaults, relation wiring, and generated `.ts` collection code
 * - Pins `LiveDataGuard` so automated test harnesses can never purge or write `config/collections`
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  assertHarnessCollectionsWritable,
  collectionPresetToSchema,
  generateCollectionFileContent,
  getWizardPresetSchemas,
  isMockScanCollection,
  purgeBenchmarkCollectionArtifacts,
} from "@src/services/setup/preset-collections.server";
import { isBenchmarkArtifact } from "@utils/benchmark-runtime";
import { PRESET_METADATA } from "@src/services/setup/preset-meta";
import { PRESETS, type FieldTemplate } from "@src/services/setup/presets.server";

interface NamedField {
  db_fieldName?: string;
  widget?: { Name?: string };
  fields?: NamedField[];
  collection?: string;
  displayField?: string;
  multiple?: boolean;
  options?: string[];
  default?: unknown;
}

function fieldNamed(schema: { fields?: unknown }, name: string): NamedField | undefined {
  if (!Array.isArray(schema.fields)) return undefined;
  return (schema.fields as NamedField[]).find((field) => field.db_fieldName === name);
}

/** Validate one blueprint field template against the authoring contract. */
function assertFieldTemplate(field: FieldTemplate, pathLabel: string): void {
  expect(field.db_fieldName, `${pathLabel} missing db_fieldName`).toMatch(
    /^[A-Za-z_][A-Za-z0-9_]*$/,
  );
  expect(field.label?.trim().length, `${pathLabel} missing label`).toBeGreaterThan(0);
  expect(field.helper?.trim().length, `${pathLabel} missing helper`).toBeGreaterThan(0);

  if (field.type === "select") {
    expect(
      field.options?.length,
      `${pathLabel} (select) must define non-empty options`,
    ).toBeGreaterThan(0);
  }
  if (field.type === "repeater") {
    expect(
      field.fields?.length,
      `${pathLabel} (repeater) must define non-empty child fields (AUD-025)`,
    ).toBeGreaterThan(0);
    for (const child of field.fields ?? []) {
      assertFieldTemplate(child, `${pathLabel}.${child.db_fieldName}`);
    }
  }
  if (field.type === "reference") {
    expect(
      field.collection?.trim().length,
      `${pathLabel} (reference) must specify target collection`,
    ).toBeGreaterThan(0);
    expect(
      field.displayField?.trim().length,
      `${pathLabel} (reference) must specify displayField`,
    ).toBeGreaterThan(0);
  }
}

describe("preset-collections.server", () => {
  it("enables revision history on editable preset content and pins the default limit", () => {
    // Revision is opt-out: preset content defaults to `true`; structural tables set
    // `revision: false` explicitly in the blueprint (see `collectionPresetToSchema`).
    for (const preset of PRESETS) {
      for (const collection of preset.collections ?? []) {
        const where = `${preset.id}/${collection.name}`;
        const schema = collectionPresetToSchema(collection);
        const revisionEnabled = collection.revision ?? true;

        expect(schema.revision, where).toBe(revisionEnabled);
        if (revisionEnabled) {
          expect(schema.revisionLimit, where).toBe(100);
        } else {
          expect(schema.revisionLimit, where).toBeUndefined();
        }

        const content = generateCollectionFileContent(collection);
        if (revisionEnabled) {
          expect(content, where).toContain("revision: true,");
          expect(content, where).toContain("revisionLimit: 100,");
        } else {
          expect(content, where).not.toContain("revision: true,");
          expect(content, where).not.toContain("revisionLimit:");
        }
      }
    }

    // The blog blueprint is the reference case: posts, categories, and authors
    // all carry a history flag and a limit.
    const blog = PRESETS.find((preset) => preset.id === "blog");
    for (const collection of blog?.collections ?? []) {
      expect(collectionPresetToSchema(collection).revision).toBe(true);
    }
  });

  it.each(["tax_rates", "shipping_zones", "carts", "orders"])(
    "keeps %s structural (revision opt-out) in its blueprint",
    (name) => {
      const matches = PRESETS.flatMap((preset) =>
        (preset.collections ?? []).filter((collection) => collection.name === name),
      );
      expect(matches.length, `${name} should be declared`).toBeGreaterThan(0);
      for (const collection of matches) {
        expect(collection.revision, `${name} should opt out`).toBe(false);
        expect(collectionPresetToSchema(collection).revision).toBe(false);
      }
    },
  );

  it("resolves blog preset from presets.ts with lowercase ids", async () => {
    const schemas = await getWizardPresetSchemas("blog");
    expect(schemas.length).toBe(3);
    expect(schemas.map((s) => s._id).sort()).toEqual(["authors", "categories", "posts"]);
  });

  it("wires blog relations, nested categories, and publishable plan prices", () => {
    const blog = PRESETS.find((preset) => preset.id === "blog");
    const posts = collectionPresetToSchema(
      blog!.collections!.find((collection) => collection.name === "posts")!,
    );
    const categories = collectionPresetToSchema(
      blog!.collections!.find((collection) => collection.name === "categories")!,
    );
    expect(fieldNamed(posts, "author")).toMatchObject({
      collection: "authors",
      displayField: "name",
    });
    expect(fieldNamed(posts, "categories")).toMatchObject({
      collection: "categories",
      displayField: "name",
      multiple: true,
    });
    expect(fieldNamed(posts, "tags")?.widget?.Name).toBe("Tags");
    expect(fieldNamed(categories, "parent")).toMatchObject({
      collection: "categories",
      displayField: "name",
    });

    const saas = PRESETS.find((preset) => preset.id === "saas");
    const pricing = collectionPresetToSchema(
      saas!.collections!.find((collection) => collection.name === "pricing")!,
    );
    expect(fieldNamed(pricing, "currency")?.default).toBe("EUR");
    expect(fieldNamed(pricing, "interval")?.options).toEqual(["month", "year", "once"]);
    expect(fieldNamed(pricing, "features")?.fields?.map((child) => child.db_fieldName)).toEqual([
      "text",
    ]);
    expect(saas?.features).toEqual(["Features", "Pricing plans", "Documentation"]);

    const agency = PRESETS.find((preset) => preset.id === "agency");
    const services = collectionPresetToSchema(
      agency!.collections!.find((collection) => collection.name === "services")!,
    );
    expect(fieldNamed(services, "features")?.widget?.Name).toBe("Repeater");
    expect(agency?.features).toEqual(["Projects", "Services", "Team"]);

    const corporate = PRESETS.find((preset) => preset.id === "corporate");
    expect(corporate?.features).toEqual(["Team", "Careers", "Press"]);
    const press = collectionPresetToSchema(
      corporate!.collections!.find((collection) => collection.name === "press")!,
    );
    expect(fieldNamed(press, "date")?.widget?.Name).toBe("DateTime");
  });

  it("generates valid collection files with _id and no dead widgets import", () => {
    const blog = PRESETS.find((p) => p.id === "blog");
    const posts = blog?.collections?.[0];
    expect(posts).toBeDefined();

    const content = generateCollectionFileContent(posts!);
    // The `@src/widgets` barrel was removed in df0ba4393 — generated files must not
    // reference it (it breaks svelte-check on config/collections and is stripped
    // by the compilation transformer anyway).
    expect(content).not.toContain('import { widgets } from "@src/widgets"');
    expect(content).toContain('_id: "posts"');
    expect(content).toContain("config/collections/posts.ts");
  });

  it("emits ecommerce variant children, relation targets, and checkout fields", () => {
    const ecommerce = PRESETS.find((p) => p.id === "ecommerce");
    const products = ecommerce?.collections?.find((collection) => collection.name === "products");
    const orders = ecommerce?.collections?.find((collection) => collection.name === "orders");
    const coupons = ecommerce?.collections?.find((collection) => collection.name === "coupons");
    expect(products).toBeDefined();
    expect(orders).toBeDefined();
    expect(coupons).toBeDefined();

    const productSchema = collectionPresetToSchema(products!);
    const variant = fieldNamed(productSchema, "variants");
    expect(variant?.widget?.Name).toBe("Repeater");
    expect(variant?.fields?.map((child) => child.db_fieldName)).toEqual([
      "sku",
      "title",
      "price",
      "inventory",
      "downloadable",
    ]);
    const categories = fieldNamed(productSchema, "categories");
    expect(categories?.collection).toBe("product_categories");
    expect(categories?.displayField).toBe("name");
    expect(categories?.multiple).toBe(true);
    expect(fieldNamed(productSchema, "stockStatus")).toBeUndefined();
    expect(fieldNamed(productSchema, "taxClass")?.options).toEqual(["standard", "reduced", "zero"]);
    const history = fieldNamed(productSchema, "priceHistory");
    expect(history?.widget?.Name).toBe("Repeater");
    expect(history?.fields?.map((child) => child.db_fieldName)).toEqual(["amount", "recordedAt"]);

    const carts = ecommerce?.collections?.find((collection) => collection.name === "carts");
    const cartSchema = collectionPresetToSchema(carts!);
    expect(fieldNamed(cartSchema, "invoiceNumber")).toBeUndefined();

    const orderSchema = collectionPresetToSchema(orders!);
    expect(fieldNamed(orderSchema, "stripePaymentIntentId")?.widget?.Name).toBe("Input");
    expect(fieldNamed(orderSchema, "trackingUrl")?.widget?.Name).toBe("Input");
    expect(fieldNamed(orderSchema, "shippingZone")).toBeUndefined();
    expect(fieldNamed(orderSchema, "paymentMethod")?.options).toEqual([
      "stripe",
      "cod",
      "bank_transfer",
    ]);
    expect(fieldNamed(orderSchema, "invoiceNumber")?.widget?.Name).toBe("Input");
    expect(fieldNamed(orderSchema, "withdrawalAt")?.widget?.Name).toBe("DateTime");

    const couponSchema = collectionPresetToSchema(coupons!);
    expect(fieldNamed(couponSchema, "expiresAt")?.widget?.Name).toBe("DateTime");

    const content = generateCollectionFileContent(products!);
    expect(content).toContain('collection: "product_categories"');
    expect(content).toContain('db_fieldName: "sku"');
    expect(content).not.toContain('import { widgets } from "@src/widgets"');
  });

  it("maps field types to core widget names for database schemas", () => {
    const blog = PRESETS.find((p) => p.id === "blog");
    const posts = blog?.collections?.[0];
    const schema = collectionPresetToSchema(posts!);
    const titleField = schema.fields?.find((f: any) => (f as any).db_fieldName === "title") as {
      widget?: { Name?: string };
    };
    expect(titleField?.widget?.Name).toBe("Input");
  });

  it("falls back to benchmark PRESET_COLLECTIONS for demo preset", async () => {
    const schemas = await getWizardPresetSchemas("demo");
    expect(schemas.some((s) => s._id === "BenchmarkStable")).toBe(true);
    expect(schemas.some((s) => s._id === "redirects")).toBe(true);
  });

  it("detects BenchmarkStable as a benchmark artifact", () => {
    expect(isBenchmarkArtifact("BenchmarkStable.ts")).toBe(true);
    expect(isBenchmarkArtifact("benchmarkstable.js")).toBe(true);
    expect(isBenchmarkArtifact("mock_collection_42.js")).toBe(true);
    expect(isBenchmarkArtifact("posts.ts")).toBe(false);
  });

  it("detects mock scan collections for GraphQL exclusion", () => {
    expect(isMockScanCollection("mock-collection-0", "Mock Collection 0")).toBe(true);
    expect(isMockScanCollection("mock_collection_42")).toBe(true);
    expect(isMockScanCollection("mockcollection42")).toBe(true);
    expect(isMockScanCollection("BenchmarkStable")).toBe(false);
    expect(isMockScanCollection("benchmark_authors")).toBe(false);
  });

  it("refuses the live collections dir from an automated harness", () => {
    expect(() => assertHarnessCollectionsWritable(path.resolve("config/collections"))).toThrow(
      /LiveDataGuard/,
    );
    expect(() =>
      assertHarnessCollectionsWritable(path.resolve("config/collections/nested")),
    ).toThrow(/LiveDataGuard/);
    expect(() =>
      assertHarnessCollectionsWritable(path.resolve("config/test-collections")),
    ).not.toThrow();
  });

  it("purge removes benchmark test workspaces", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const sourceDir = path.resolve("config/test-collections/purge-test");
    const compiledDir = path.resolve(".compiledCollections/test-collections/purge-test");
    try {
      await fs.mkdir(sourceDir, { recursive: true });
      await fs.mkdir(compiledDir, { recursive: true });
      const sourceArtifact = path.join(sourceDir, "BenchmarkStable.ts");
      const compiledArtifact = path.join(compiledDir, "BenchmarkStable.js");
      await fs.writeFile(sourceArtifact, "export default {};", "utf-8");
      await fs.writeFile(compiledArtifact, "export default {};", "utf-8");

      const removed = await purgeBenchmarkCollectionArtifacts();
      expect(removed).toBeGreaterThanOrEqual(2);
      expect(
        await fs
          .access(sourceArtifact)
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
      expect(
        await fs
          .access(compiledArtifact)
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
    } finally {
      // Hermetic: never leave benchmark artifacts in the repo, even on failure.
      await fs.rm(sourceDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(compiledDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("full wipe targets the active collections dir, never the live one", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const liveDir = path.resolve("config/collections");
    const testDir = path.resolve("config/test-collections");
    const liveMarker = path.join(liveDir, "live-marker-collection.ts");
    const testMarker = path.join(testDir, "test-marker-collection.ts");
    const exists = (target: string) =>
      fs
        .access(target)
        .then(() => true)
        .catch(() => false);

    try {
      await fs.mkdir(liveDir, { recursive: true });
      await fs.mkdir(testDir, { recursive: true });
      await fs.writeFile(liveMarker, "export default {};", "utf-8");
      await fs.writeFile(testMarker, "export default {};", "utf-8");

      await purgeBenchmarkCollectionArtifacts({ wipeAllSource: true });

      // A setup completion (including the E2E wizard) must never delete the
      // developer's live collection files.
      expect(await exists(liveMarker)).toBe(true);
      expect(await exists(testMarker)).toBe(false);
    } finally {
      await fs.rm(liveMarker, { force: true }).catch(() => {});
      await fs.rm(testMarker, { force: true }).catch(() => {});
    }
  });

  it("keeps client PRESET_METADATA and server PRESETS in 1:1 lockstep (SV-036, SV-038)", () => {
    expect(PRESET_METADATA.map((p) => p.id)).toEqual(PRESETS.map((p) => p.id));

    for (const serverPreset of PRESETS) {
      const clientPreset = PRESET_METADATA.find((p) => p.id === serverPreset.id);
      expect(clientPreset, `Missing PRESET_METADATA for ${serverPreset.id}`).toBeDefined();
      expect(clientPreset!.title).toBe(serverPreset.title);
      expect(clientPreset!.description).toBe(serverPreset.description);
      expect(clientPreset!.icon).toBe(serverPreset.icon);
      expect(clientPreset!.complexity).toBe(serverPreset.complexity);
      expect(clientPreset!.features).toEqual(serverPreset.features);

      const serverColNames = (serverPreset.collections ?? []).map((c) => c.name);
      const clientColNames = (clientPreset!.collections ?? []).map((c) => c.name);
      for (const clientColName of clientColNames) {
        expect(
          serverColNames,
          `Client preset ${serverPreset.id} advertises collection '${clientColName}' missing from server PRESETS`,
        ).toContain(clientColName);
      }
    }
  });

  it("validates every field in every starter blueprint against the widget catalog and structural rules (AUD-025)", () => {
    // No importable widget-name constant exists: `WIDGET_NAME_BY_TYPE` in
    // `preset-collections.server.ts` is module-private, and the runtime widget
    // registry (`widget-store.svelte.ts`) is populated dynamically from the Vite
    // glob scanner. These 12 names mirror that private map's values.
    const VALID_WIDGET_NAMES = new Set([
      "Input",
      "RichText",
      "Slug",
      "MediaUpload",
      "Relation",
      "Number",
      "Select",
      "SEO",
      "Repeater",
      "DateTime",
      "Checkbox",
      "Tags",
    ]);

    for (const preset of PRESETS) {
      for (const collection of preset.collections ?? []) {
        const prefix = `${preset.id}/${collection.name}`;
        expect(collection.fields.length, `${prefix} has no fields`).toBeGreaterThan(0);

        for (const field of collection.fields) {
          assertFieldTemplate(field, `${prefix}.${field.db_fieldName}`);
        }

        const schema = collectionPresetToSchema(collection);
        for (const rawField of (schema.fields ?? []) as NamedField[]) {
          const widgetName = rawField.widget?.Name ?? "";
          expect(
            VALID_WIDGET_NAMES.has(widgetName),
            `${prefix}.${rawField.db_fieldName} resolved to unknown widget '${widgetName}'`,
          ).toBe(true);
        }

        const emitted = generateCollectionFileContent(collection);
        expect(emitted, `${prefix} generated file missing default export`).toContain(
          "export default {",
        );
        expect(emitted, `${prefix} generated file missing _id`).toContain(
          `_id: "${collection.name}"`,
        );
      }
    }
  });

  it("pins PageTitle <svelte:head><title> contract so every route sets <Page> · <SiteName> (AUD-041)", () => {
    const pageTitleSource = fs.readFileSync(
      path.resolve("src/components/page-title.svelte"),
      "utf-8",
    );
    expect(pageTitleSource).toContain("<svelte:head>");
    expect(pageTitleSource).toContain("<title>{documentTitle}</title>");
    expect(pageTitleSource).toContain("`${name.trim()} · ${siteName}`");
  });
});
