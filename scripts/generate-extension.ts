/**
 * @file scripts/generate-extension.ts
 * @description Scaffolds a new SveltyCMS extension in the directory that
 * `scripts/extract-extension.ts` resolves, so a generated extension can be
 * extracted, tested and built without hand edits.
 *
 * Supports:
 * - widget: src/widgets/custom/<name>
 * - dashboard: src/routes/(app)/dashboard/widgets/<name>
 * - plugin: src/plugins/<name>
 *
 * Usage:
 *   bun run scripts/generate-extension.ts <type> <name> [rootDir]
 *
 * Example:
 *   bun run extension:generate widget phone-number
 *   bun run extension:generate plugin my-plugin
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type ExtensionType = "widget" | "dashboard" | "plugin";

const EXTENSION_TYPES: readonly ExtensionType[] = ["widget", "dashboard", "plugin"];
const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export function normalizeName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid extension name "${raw}". Use lowercase kebab-case, e.g. "phone-number".`,
    );
  }
  return name;
}

export function extensionSourceDir(
  type: ExtensionType,
  name: string,
  root = process.cwd(),
): string {
  switch (type) {
    case "widget":
      return join(root, "src/widgets/custom", name);
    case "dashboard":
      return join(root, "src/routes/(app)/dashboard/widgets", name);
    case "plugin":
      return join(root, "src/plugins", name);
  }
}

function titleCase(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function pascalCase(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function camelCase(name: string): string {
  const pascal = pascalCase(name);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

function manifestFor(type: ExtensionType, name: string): Record<string, unknown> {
  return {
    id: name,
    name: titleCase(name),
    description: `${titleCase(name)} ${type === "dashboard" ? "dashboard widget" : type}.`,
    icon: "mdi:puzzle-outline",
    version: "1.0.0",
    type: type === "dashboard" ? "dashboard-widget" : type,
    author: "SveltyCMS Community",
    license: "MIT",
    sveltycms: ">=0.1.0",
    category: type === "widget" ? "fields" : type === "dashboard" ? "diagnostics" : "utilities",
    ...(type === "dashboard" ? { component: "index", defaultSize: { w: 1, h: 1 } } : {}),
  };
}

function widgetFiles(name: string): Record<string, string> {
  const Name = pascalCase(name);
  return {
    "widget.json": JSON.stringify(manifestFor("widget", name), null, 2) + "\n",
    "index.ts": `/**
 * @file src/widgets/custom/${name}/index.ts
 * @description ${titleCase(name)} widget definition.
 */

import type { FieldInstance } from "@src/content/types";
import { createWidget } from "@src/widgets/widget-factory";
import { nullable, string, type InferInput as ValibotInput } from "valibot";

const validationSchema = (field: FieldInstance) =>
  field.required ? string(\`\${field.label} is required.\`) : nullable(string());

const ${Name}Widget = createWidget({
  Name: "${Name}",
  version: "1.0.0",
  sveltycms: ">=0.1.0",
  Icon: "mdi:puzzle-outline",
  Description: "${titleCase(name)} widget.",
  validationSchema,
  defaults: {},
  GuiSchema: {
    label: { widget: "Input", required: true },
    db_fieldName: { widget: "Input", required: false },
    required: { widget: "Toggles", required: false },
    placeholder: { widget: "Input", required: false },
  },
});

export default ${Name}Widget;
export type ${Name}WidgetData = ValibotInput<ReturnType<typeof validationSchema>>;
`,
    "README.md": `# ${titleCase(name)} widget\n\nGenerated with \`bun run extension:generate widget ${name}\`.\n\n- Definition: \`index.ts\`\n- Manifest: \`widget.json\`\n- Tests: \`tests/${name}.test.ts\`\n\nExtract a portable package with \`bun run extension:extract widget ${name}\`.\n`,
  };
}

function pluginFiles(name: string): Record<string, string> {
  const camel = camelCase(name);
  return {
    "plugin.json":
      JSON.stringify(
        {
          ...manifestFor("plugin", name),
          license: "free",
          price: 0,
          commercial: false,
          capabilities: [],
        },
        null,
        2,
      ) + "\n",
    "index.ts": `/**
 * @file src/plugins/${name}/index.ts
 * @description ${titleCase(name)} plugin scaffold.
 */

import { definePlugin } from "../define-plugin";

export const ${camel}Plugin = definePlugin({
  metadata: {
    id: "${name}",
    name: "${titleCase(name)}",
    version: "1.0.0",
    description: "${titleCase(name)} plugin.",
    author: "SveltyCMS Community",
    icon: "mdi:puzzle-outline",
    enabled: false,
    category: "utilities",
    capabilities: [],
  },
  config: {
    public: {},
    private: {},
  },
  parts: [],
});

export default ${camel}Plugin;
`,
    "README.md": `# ${titleCase(name)} plugin\n\nGenerated with \`bun run extension:generate plugin ${name}\`.\n\n- Definition: \`index.ts\`\n- Manifest: \`plugin.json\`\n- Tests: \`tests/${name}.test.ts\`\n\nExtract a portable package with \`bun run extension:extract plugin ${name}\`.\n`,
  };
}

function dashboardFiles(name: string): Record<string, string> {
  return {
    "widget.json": JSON.stringify(manifestFor("dashboard", name), null, 2) + "\n",
    "index.svelte": `<script lang="ts" module>
  export const widgetMeta = {
    name: "${titleCase(name)}",
    icon: "mdi:puzzle-outline",
    description: "${titleCase(name)} dashboard widget.",
    defaultSize: { w: 1, h: 1 },
  };
</script>

<script lang="ts">
  let { label = "${titleCase(name)}" }: { label?: string } = $props();
</script>

<div class="dashboard-widget">
  <p>{label}</p>
</div>
`,
    "readme.mdx": `# ${titleCase(name)}\n\nGenerated with \`bun run extension:generate dashboard ${name}\`.\n\nExtract a portable package with \`bun run extension:extract dashboard ${name}\`.\n`,
  };
}

function testFile(type: ExtensionType, name: string): string {
  const manifestFile = type === "plugin" ? "plugin.json" : "widget.json";
  return `import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("${name} ${type}", () => {
  it("declares a manifest with the extension id", () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL("../${manifestFile}", import.meta.url)), "utf-8"),
    ) as { id: string; name: string };
    expect(manifest.id).toBe("${name}");
    expect(manifest.name.length).toBeGreaterThan(0);
  });
});
`;
}

export interface GenerateResult {
  type: ExtensionType;
  name: string;
  dir: string;
  files: string[];
}

export function generateExtension(
  typeArg: string,
  nameArg: string,
  rootArg?: string,
): GenerateResult {
  const type = typeArg.toLowerCase() as ExtensionType;
  if (!EXTENSION_TYPES.includes(type)) {
    throw new Error(`Unknown extension type "${typeArg}". Expected: widget, dashboard, or plugin.`);
  }
  const name = normalizeName(nameArg);
  const root = rootArg ? resolve(rootArg) : process.cwd();
  const dir = extensionSourceDir(type, name, root);

  if (existsSync(dir)) {
    throw new Error(`Extension directory already exists: ${dir}`);
  }

  const base =
    type === "widget"
      ? widgetFiles(name)
      : type === "plugin"
        ? pluginFiles(name)
        : dashboardFiles(name);
  const files: Record<string, string> = {
    ...base,
    [`tests/${name}.test.ts`]: testFile(type, name),
  };

  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf-8");
  }

  return { type, name, dir, files: Object.keys(files) };
}

if (import.meta.main) {
  const [typeArg, nameArg, rootArg] = process.argv.slice(2);
  if (!typeArg || !nameArg) {
    console.error(
      "Usage: bun run scripts/generate-extension.ts <widget|dashboard|plugin> <name> [rootDir]",
    );
    process.exit(1);
  }
  try {
    const result = generateExtension(typeArg, nameArg, rootArg);
    console.log(`✅ Created ${result.type} "${result.name}" in ${result.dir}`);
    for (const file of result.files) console.log(`   + ${file}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
