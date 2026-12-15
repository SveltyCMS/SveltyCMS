#!/usr/bin/env bun
/**
 * @file scripts/generate-plugin-manifests.ts
 * @description
 * Writes the documented `plugin.json` manifest into every user-facing plugin
 * folder by importing that plugin's own `index.ts` metadata. The manifest is the
 * packaging contract from `docs/development/plugins/marketplace.mdx`; deriving it
 * from the live definition keeps `id`, `name`, `description`, `version`,
 * `category`, `icon` and `capabilities` from drifting.
 *
 * Internal runtime primitives (`storage`, `wasm`) are not user-facing packages
 * and are skipped. The `license` field records the commercial tier (`free`,
 * `freemium`, `paid`) from the `PRICING` map below, `price` carries the EUR
 * marketplace list price from the `PRICE` map, and non-free tiers carry a
 * `pricingNote` describing what remains free after the 14-day trial.
 * `commercial: true` marks every monetized (freemium or paid) package.
 *
 * Usage:
 *   bun run scripts/generate-plugin-manifests.ts
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

interface PluginMetadataLike {
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  category?: string;
  icon?: string;
  capabilities?: string[];
}

interface PluginLike {
  metadata: PluginMetadataLike;
}

/** Internal runtime primitives, not marketplace packages. */
const INTERNAL = new Set(["storage", "wasm"]);

/** Marketplace list price in EUR per plugin id; free plugins default to 0. */
const PRICE: Record<string, number> = {
  commerce: 49,
  "editable-website": 14.99,
  pagespeed: 19.99,
  "shipping-live": 19,
  "smart-importer": 99,
  stripe: 4.99,
  taxjar: 19,
  "unified-data-hub": 59,
  webmcp: 29.99,
};

/**
 * Commercial tier per plugin id, based on the `checkExtensionLicense` call sites
 * in each plugin:
 * - `free`     — no license gate anywhere in the plugin.
 * - `freemium` — a basic path stays free (or degrades gracefully) after the
 *                trial; advanced paths are gated.
 * - `paid`     — a premium route/feature hard-blocks after the trial with no
 *                free fallback.
 * Unknown ids default to `free`.
 */
const PRICING: Record<string, "free" | "freemium" | "paid"> = {
  "ab-testing": "free",
  analytics: "free",
  captcha: "free",
  commerce: "freemium",
  "cookie-consent": "free",
  "editable-website": "freemium",
  "focal-point": "free",
  forms: "free",
  pagespeed: "freemium",
  "redirect-manager": "free",
  search: "free",
  "shipping-live": "freemium",
  sitemap: "free",
  "smart-importer": "freemium",
  stripe: "freemium",
  taxjar: "freemium",
  "unified-data-hub": "paid",
  webmcp: "paid",
};

/** Post-trial note for gated tiers; `free` plugins omit it. */
const PRICING_NOTE: Record<"freemium" | "paid", string> = {
  freemium: "Basic free; advanced features need a license after the 14-day trial",
  paid: "Requires a license after the 14-day trial",
};

function isPlugin(value: unknown): value is PluginLike {
  if (!value || typeof value !== "object") return false;
  const metadata = (value as { metadata?: unknown }).metadata;
  if (!metadata || typeof metadata !== "object") return false;
  const id = (metadata as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0;
}

/** First quoted string for a key inside the metadata block. */
function stringField(block: string, key: string): string | undefined {
  const match = new RegExp(`${key}\\s*:\\s*(?:"([^"]*)"|'([^']*)')`).exec(block);
  return match?.[1] ?? match?.[2];
}

function arrayField(block: string, key: string): string[] | undefined {
  const match = new RegExp(`${key}\\s*:\\s*\\[([^\\]]*)\\]`).exec(block);
  if (!match) return undefined;
  return [...match[1].matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1]);
}

/**
 * Source fallback for plugins whose `index.ts` imports Svelte runes stores
 * (`$state`), which Bun cannot execute outside the compiler. Parses only the
 * `metadata:` block, so unrelated `id:`/`icon:` keys elsewhere cannot leak in.
 */
function parseMetadata(source: string): PluginMetadataLike | null {
  const start = source.indexOf("metadata:");
  if (start < 0) return null;
  const rest = source.slice(start);
  const end = rest.search(/\n\s*(?:config|parts|ui)\s*:/);
  const block = end > 0 ? rest.slice(0, end) : rest;

  const id = stringField(block, "id");
  const name = stringField(block, "name");
  const version = stringField(block, "version");
  if (!id || !name || !version) return null;

  return {
    id,
    name,
    version,
    description: stringField(block, "description") ?? "",
    author: stringField(block, "author"),
    category: stringField(block, "category"),
    icon: stringField(block, "icon"),
    capabilities: arrayField(block, "capabilities"),
  };
}

const root = join(process.cwd(), "src", "plugins");
const hostVersion = ((): string => {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
    if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
      const version = (manifest as { version?: unknown }).version;
      if (typeof version === "string") return version;
    }
  } catch {
    // catch-allow: the fallback below is the gate's own inherited default shape
  }
  return "0.21.0";
})();
let written = 0;

for (const name of readdirSync(root).sort()) {
  if (INTERNAL.has(name)) continue;
  const indexPath = join(root, name, "index.ts");
  if (!existsSync(indexPath)) continue;

  let metadata: PluginMetadataLike | null = null;
  try {
    const module: Record<string, unknown> = await import(pathToFileURL(indexPath).href);
    metadata = Object.values(module).find(isPlugin)?.metadata ?? null;
  } catch {
    // catch-allow: rune-bearing plugin modules cannot execute under Bun;
    // fall back to parsing the metadata block from source.
  }
  metadata ??= parseMetadata(readFileSync(indexPath, "utf8"));

  if (!metadata) {
    console.warn(`⚠️  ${name}: no plugin metadata found — manifest skipped`);
    continue;
  }
  const tier = PRICING[metadata.id] ?? "free";
  const manifest: Record<string, unknown> = {
    id: metadata.id,
    name: metadata.name,
    description: metadata.description,
    version: metadata.version,
    cmsVersionRange: `>=${hostVersion}`,
    author: metadata.author ?? "SveltyCMS",
    type: "plugin",
    license: tier,
    price: PRICE[metadata.id] ?? 0,
    commercial: tier !== "free",
    category: metadata.category ?? "content",
    icon: metadata.icon ?? "mdi:puzzle",
    capabilities: metadata.capabilities ?? [],
  };
  if (tier !== "free") manifest.pricingNote = PRICING_NOTE[tier];

  writeFileSync(join(root, name, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  written += 1;
  console.log(`✅ ${name}/plugin.json`);
}

console.log(`\n${written} plugin manifest(s) written.`);
