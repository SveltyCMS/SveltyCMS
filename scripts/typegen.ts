/**
 * @file scripts/typegen.ts
 * @description CLI for the schema-driven TypeScript type generator (`bun run typegen`).
 *
 * Loads every compiled collection schema from `.compiledCollections`, renders
 * them through `generateTypegen()` and writes `src/types/sveltycms-types.ts`.
 * Compiled collection files call `globalThis.widgets.<alias>(...)`, so the CLI
 * installs a lightweight stub proxy before importing them - no SvelteKit or
 * database stack is started.
 *
 * Usage:
 *   bun run typegen                    # write the types file
 *   bun run typegen --check            # exit 1 when the file is missing or stale
 *   bun run typegen --out <file>       # custom output path
 *   bun run typegen --compiled <dir>   # custom compiled collections dir
 *   bun run typegen --stdout           # print instead of writing
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  canonicalWidgetName,
  generateTypegen,
  type TypegenSchema,
} from "../src/utils/typegen/typegen";

const DEFAULT_OUT = path.join("src", "types", "sveltycms-types.ts");
const DEFAULT_COMPILED = ".compiledCollections";

const USAGE = `Usage: bun run typegen [options]

Options:
  --out <file>        Output file (default: ${DEFAULT_OUT})
  --compiled <dir>    Compiled collection dir (default: ${DEFAULT_COMPILED})
  --check             Exit 1 when the output file is missing or stale
  --stdout            Print the generated types instead of writing
  --help, -h          Show this help
`;

export interface CliOptions {
  out: string;
  compiled: string;
  check: boolean;
  stdout: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    out: DEFAULT_OUT,
    compiled: DEFAULT_COMPILED,
    check: false,
    stdout: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--check") {
      options.check = true;
    } else if (arg === "--stdout") {
      options.stdout = true;
    } else if (arg === "--out" || arg === "--compiled") {
      const value = argv[index + 1];
      if (!value) throw new Error(`typegen: ${arg} needs a value`);
      index++;
      if (arg === "--out") options.out = value;
      else options.compiled = value;
    } else {
      throw new Error(`typegen: unknown option "${arg}" (try --help)`);
    }
  }

  return options;
}

/**
 * Install a `globalThis.widgets` stand-in. Compiled schemas call
 * `widgets.text({...})`, `widgets.group({...})` etc.; the stub records the call
 * name as the widget Name so `canonicalWidgetName()` can map aliases (text ->
 * Input). Properties the generator needs (label, options, fields, ...) are
 * already passed by the compiled module and are kept.
 */
export function installWidgetsStub(): void {
  const proxy = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop !== "string") return undefined;
        return (definition: Record<string, unknown> = {}) => ({
          ...definition,
          widget: { Name: canonicalWidgetName({ widget: prop }) },
        });
      },
    },
  );
  (globalThis as { widgets?: unknown }).widgets = proxy;
}

function isSchema(value: unknown): value is TypegenSchema {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as TypegenSchema;
  return Array.isArray(candidate.fields) || typeof candidate.slug === "string";
}

async function walkJsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkJsFiles(full)));
    } else if (entry.isFile() && /\.(js|mjs)$/.test(entry.name) && !entry.name.startsWith(".")) {
      out.push(full);
    }
  }
  return out.sort();
}

async function loadSchemas(dir: string): Promise<TypegenSchema[]> {
  const files = await walkJsFiles(dir);
  const schemas: TypegenSchema[] = [];
  for (const file of files) {
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const candidate = mod.schema ?? mod.default ?? mod.collection;
    if (isSchema(candidate)) schemas.push(candidate);
  }
  return schemas;
}

function relativeToCwd(target: string): string {
  return path.relative(process.cwd(), target) || target;
}

async function main(argv: string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const compiledDir = path.resolve(options.compiled);
  installWidgetsStub();

  let schemas: TypegenSchema[];
  try {
    schemas = await loadSchemas(compiledDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      console.error(`typegen: compiled collections not found at ${relativeToCwd(compiledDir)}`);
      console.error(
        "typegen: compile collections first (Collections Builder save or the compiler CLI)",
      );
      return 1;
    }
    throw error;
  }

  if (schemas.length === 0) {
    // Fail closed: with zero compiled schemas we would render a near-empty module and
    // overwrite good output, so refuse instead - no write, no --stdout print, exit 1.
    console.error(
      `typegen: no compiled collection schemas found in ${relativeToCwd(compiledDir)}; nothing written`,
    );
    console.error(
      "typegen: compile collections first (Collections Builder save or the compiler CLI)",
    );
    return 1;
  }

  const output = generateTypegen(schemas);
  if (options.stdout) {
    process.stdout.write(output);
    return 0;
  }

  const outPath = path.resolve(options.out);
  const label = relativeToCwd(outPath);
  let current: string | null = null;
  try {
    current = await readFile(outPath, "utf8");
  } catch {
    current = null;
  }

  if (options.check) {
    if (current === output) {
      console.log(`typegen: ${label} is up to date (${schemas.length} collection(s))`);
      return 0;
    }
    console.error(
      `typegen: ${label} is ${current === null ? "missing" : "stale"} - run bun run typegen`,
    );
    return 1;
  }

  if (current === output) {
    console.log(`typegen: ${label} unchanged (${schemas.length} collection(s))`);
    return 0;
  }

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, output, "utf8");
  console.log(`typegen: wrote ${label} (${schemas.length} collection(s))`);
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
