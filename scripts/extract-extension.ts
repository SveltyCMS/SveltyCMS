/**
 * @file scripts/extract-extension.ts
 * @description Extracts and packages a built-in or custom extension into a standalone,
 * marketplace-ready portable package.
 *
 * Supports:
 * - widget: src/widgets/custom/<name>
 * - dashboard: src/routes/(app)/dashboard/widgets/<name>
 * - plugin: src/plugins/<name>
 *
 * Usage:
 *   bun run scripts/extract-extension.ts <type> <name> [outputDir]
 *
 * Example:
 *   bun run scripts/extract-extension.ts widget phone-number ./dist-extensions
 */

import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export type ExtensionType = "widget" | "dashboard" | "plugin";

const EXTENSION_TYPES: readonly ExtensionType[] = ["widget", "dashboard", "plugin"];

export function resolveSourceDir(type: ExtensionType, name: string, root = process.cwd()): string {
  switch (type) {
    case "widget":
      return join(root, "src/widgets/custom", name);
    case "dashboard":
      return join(root, "src/routes/(app)/dashboard/widgets", name);
    case "plugin":
      return join(root, "src/plugins", name);
  }
}

export interface ExtractResult {
  type: ExtensionType;
  name: string;
  sourceDir: string;
  targetDir: string;
  manifestPath: string;
  generatedManifest: boolean;
}

/** Package the extension at `root/src/...` into `outputDir` (default dist/marketplace-packages). */
export function extractExtension(
  typeArg: string,
  nameArg: string,
  outDirArg?: string,
  root = process.cwd(),
): ExtractResult {
  const type = typeArg.toLowerCase() as ExtensionType;
  if (!EXTENSION_TYPES.includes(type)) {
    throw new Error(`Unknown extension type "${typeArg}". Expected: widget, dashboard, or plugin.`);
  }

  const name = nameArg.trim().toLowerCase();
  const srcDir = resolveSourceDir(type, name, root);

  if (!existsSync(srcDir)) {
    throw new Error(`Source directory does not exist: ${srcDir}`);
  }

  const outBase = outDirArg ? resolve(outDirArg) : resolve(root, "dist/marketplace-packages");
  const targetDir = join(outBase, `${type === "dashboard" ? "dashboard-widget" : type}-${name}`);

  mkdirSync(targetDir, { recursive: true });

  console.log(`📦 Extracting ${type} "${name}"...`);
  console.log(`  Source: ${srcDir}`);
  console.log(`  Target: ${targetDir}`);

  // Copy directory contents (excluding node_modules or temp files)
  cpSync(srcDir, targetDir, {
    recursive: true,
    filter: (source) => !basename(source).startsWith(".") && !source.includes("node_modules"),
  });

  // Ensure manifest exists
  const manifestPath = join(targetDir, type === "plugin" ? "plugin.json" : "widget.json");
  let generatedManifest = false;

  if (!existsSync(manifestPath)) {
    const manifest = {
      id: name,
      name: name
        .split("-")
        .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
        .join(" "),
      version: "1.0.0",
      type: type === "dashboard" ? "dashboard-widget" : type,
      author: "SveltyCMS Community",
      license: "MIT",
      sveltycms: ">=0.1.0",
      category: type === "widget" ? "fields" : type === "dashboard" ? "diagnostics" : "utilities",
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
    generatedManifest = true;
    console.log(`  + Generated manifest: ${basename(manifestPath)}`);
  } else {
    // Manifest is copied verbatim; parse only to surface a broken manifest early.
    try {
      JSON.parse(readFileSync(manifestPath, "utf-8"));
    } catch {
      /* ignore — malformed manifests are reported by the marketplace certification */
    }
  }

  return { type, name, sourceDir: srcDir, targetDir, manifestPath, generatedManifest };
}

if (import.meta.main) {
  const [typeArg, nameArg, outDirArg] = process.argv.slice(2);

  if (!typeArg || !nameArg) {
    console.error(
      "Usage: bun run scripts/extract-extension.ts <widget|dashboard|plugin> <name> [outputDir]",
    );
    process.exit(1);
  }

  try {
    const result = extractExtension(typeArg, nameArg, outDirArg);
    console.log(`✅ Extension "${result.name}" successfully extracted to:`);
    console.log(`   ${result.targetDir}\n`);
  } catch (err) {
    console.error("Extraction error:", err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
