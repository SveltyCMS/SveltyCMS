/**
 * @file src/widgets/widgetFactory.ts
 * @description The definitive, type-safe Widget Factory for SveltyCMS.
 *
 * @features
 * - Generic-based for supreme type safety on widget-specific properties.
 * - Implements the "Three Pillars" architecture: Definition, Input, and Display.
 * - Integrates Valibot for declarative, type-safe data validation.
 * - Clean, modern, and free of legacy patterns.
 */

import { logger } from "@utils/logger";
import type { FieldInstance } from "@src/content/types";
import type { SchemaHooks } from "@src/content/schema-hooks";
import { registerForJsonRender } from "@src/services/json-render/catalog";
import type { WidgetDefinition, WidgetFactory } from "@widgets/types";
import { validateWidgetImport } from "@widgets/widget-compatibility";
import { type BaseIssue, type BaseSchema, regex } from "valibot";
import { FastLRU } from "@utils/native-utils";

/**
 * Module-level LRU cache of compiled Valibot schemas.
 * Keyed by a hash of the widget definition to avoid re-compilation
 * of identical schemas across widget loads.
 */
const schemaCache = new FastLRU<string, any>({ max: 200 });

/**
 * Retrieves a cached compiled schema for the given widget definition.
 * Returns the cached schema if found, or compiles and caches a new one.
 *
 * @param widgetDef - The widget definition to compile a schema for
 * @param compileFn - Function that performs the actual schema compilation
 * @returns The compiled Valibot schema
 */
export function getCachedSchema<T>(widgetDef: WidgetDefinition, compileFn: () => T): T {
  const cacheKey = `${widgetDef.widgetId}:${widgetDef.Name}`;

  const cached = schemaCache.get(cacheKey);
  if (cached !== undefined) {
    return cached as T;
  }

  const compiled = compileFn();
  schemaCache.set(cacheKey, compiled);
  return compiled;
}

/**
 * Invalidates the cached schema for a given widget definition.
 * Call this when the widget's validation schema changes.
 *
 * @param widgetDef - The widget definition whose cache entry should be invalidated
 */
export function invalidateSchemaCache(widgetDef: WidgetDefinition): void {
  const cacheKey = `${widgetDef.widgetId}:${widgetDef.Name}`;
  schemaCache.delete(cacheKey);
}

// A base constraint for widget-specific properties.
type WidgetProps = Record<string, unknown>;

export interface DynamicValidationConfig {
  pattern?: string;
  patternMessage?: string;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  message?: string;
  [key: string]: unknown;
}

export type FieldConfig<TProps extends WidgetProps = WidgetProps> = {
  widget?: WidgetDefinition;
  label?: string;
  db_fieldName?: string;
  permissions?: Partial<Record<"read" | "write", string[]>>;
  /** Persist this field as AES-256-GCM ciphertext at rest. */
  encrypt?: boolean;
  pattern?: string;
  patternMessage?: string;
  validation?: DynamicValidationConfig;
  tab?: string;
  section?: string;
  showIf?: unknown;
  requiredIf?: unknown;
  [key: string]: unknown;
} & TProps;

/**
 * Compiles a dynamic regex validation rule for use with Valibot schema pipes.
 * Returns null if no pattern is supplied or if pattern is invalid.
 */
export function compileDynamicRegex(pattern?: string, message = "Invalid format.") {
  if (!pattern || typeof pattern !== "string" || !pattern.trim()) return null;
  try {
    const reg = new RegExp(pattern);
    return regex(reg, message);
  } catch (err) {
    logger.warn(`[compileDynamicRegex] Invalid regular expression pattern "${pattern}":`, err);
    return null;
  }
}

/**
 * The configuration for DEFINING a widget's blueprint.
 * It's generic over the widget's custom props (TProps).
 */
export interface WidgetConfig<TProps extends WidgetProps = WidgetProps> {
  aggregations?: unknown;
  Description?: string;

  /** Type-safe default values for the widget's custom properties. */
  defaults?: Partial<TProps>;

  /** Path to the lightweight DISPLAY component for lists (e.g., EntryList.svelte). */
  displayComponentPath?: string;
  GraphqlSchema?: (params: {
    field: unknown;
    fieldName: string;
    label: string;
    collection: unknown;
    collectionNameMapping?: Map<string, string>;
  }) => {
    typeID: string | null;
    graphql: string;
    resolver?: Record<string, unknown>;
  };

  // Optional advanced features
  GuiSchema?: Record<string, unknown>;

  /** Optional function to return widget-specific translatable paths. */
  getTranslatablePaths?: (basePath: string) => string[];
  Icon?: string;

  /** Path to the interactive INPUT component used in the editor (e.g., Fields.svelte). */
  inputComponentPath?: string;

  /** Optional function to modify the request data on the server. */
  modifyRequest?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

  /** Optional function to modify a batch of request data on the server. */
  modifyRequestBatch?: (args: {
    data: Record<string, unknown>[];
    collection: unknown;
    field: unknown;
    user: unknown;
    type: string;
    tenantId?: string | null;
  }) => Promise<Record<string, unknown>[]>;
  Name: string;

  /** Semver version of the widget package (e.g. '1.0.0'). Defaults to '1.0.0'. */
  version?: string;

  /**
   * CMS version range this widget supports (e.g. '>=0.0.8').
   * Marketplace / custom packages should set this; import is refused on mismatch.
   */
  sveltycms?: string;

  /** Author or vendor of the widget package. Defaults to 'SveltyCMS'. */
  author?: string;

  /**
   * Valibot validation schema for the widget's data.
   *  Accepts either a static schema object (Valibot BaseSchema) or a function that receives the FieldInstance and returns one.
   *  Kept as `unknown` to avoid over-constraining the factory; callers may provide properly-typed Valibot schemas.
   */
  validationSchema: unknown | ((field: FieldInstance) => unknown);

  /** Optional json-render configuration for AI-native generative layouts. */
  jsonRender?: boolean | Record<string, unknown>;

  /**
   * Widget-level lifecycle hooks that run on every write path.
   * These are invoked alongside schema-level hooks for every field of this widget type.
   */
  hooks?: SchemaHooks;
}

/**
 * Statically analyzes Svelte widget input components to enforce WCAG 3.0 / ATAG 2.0 best practices.
 */
async function validateWidgetAccessibility(name: string, componentPath: string) {
  if (typeof process === "undefined" || !componentPath) return;
  try {
    const [fs, path] = await Promise.all([
      import(/* @vite-ignore */ "node:fs").catch(() => null),
      import(/* @vite-ignore */ "node:path").catch(() => null),
    ]);
    if (!fs || !path) return;

    // SvelteKit path starts with /src/... make it relative to root
    const normalizedPath = componentPath.startsWith("/") ? componentPath.slice(1) : componentPath;
    const absolutePath = path.join(process.cwd(), normalizedPath);

    if (!fs.existsSync(absolutePath)) {
      return;
    }

    const content = fs.readFileSync(absolutePath, "utf8");
    const inputMatches = content.match(/<input[^>]*>/gi) || [];
    const buttonMatches = content.match(/<button[^>]*>/gi) || [];
    const selectMatches = content.match(/<select[^>]*>/gi) || [];
    const textareaMatches = content.match(/<textarea[^>]*>/gi) || [];

    const issues: string[] = [];

    for (const match of [...inputMatches, ...selectMatches, ...textareaMatches]) {
      if (!/aria-label=/i.test(match) && !/aria-labelledby=/i.test(match) && !/id=/i.test(match)) {
        issues.push(
          `Interactive element '${match.trim()}' lacks 'aria-label', 'aria-labelledby', or 'id'.`,
        );
      }
    }

    for (const match of buttonMatches) {
      if (
        !/aria-label=/i.test(match) &&
        !/aria-labelledby=/i.test(match) &&
        !/onclick=/i.test(match) &&
        !/disabled=/i.test(match)
      ) {
        if (
          !/aria-label=/i.test(match) &&
          !/aria-labelledby=/i.test(match) &&
          /class="[^"]*icon[^"]*"/i.test(match)
        ) {
          issues.push(
            `Icon-like button '${match.trim()}' lacks an accessible name ('aria-label' or 'aria-labelledby').`,
          );
        }
      }
    }

    if (issues.length > 0) {
      logger.warn(
        `\x1b[33m[Accessibility Warning] Widget '${name}' has potential WCAG compliance issues in '${componentPath}':\n` +
          issues.map((i) => `  - ${i}`).join("\n") +
          `\x1b[0m`,
      );
    }
  } catch {
    // Ignore static analysis errors during bundling
  }
}

/**
 * Creates a new SveltyCMS widget factory.
 * @param config The static definition of the widget (its blueprint).
 * @returns A function that can be called to create type-safe field instances.
 */
export function createWidget<TProps extends WidgetProps = WidgetProps>(
  config: WidgetConfig<TProps>,
): WidgetFactory<TProps> {
  const importCheck = validateWidgetImport(
    {
      Name: config.Name,
      version: config.version,
      sveltycms: config.sveltycms,
      validationSchema: config.validationSchema,
    },
    { tier: "core" },
  );
  for (const w of importCheck.warnings) {
    logger.warn(`[createWidget] ${w}`);
  }
  if (!importCheck.ok) {
    throw new Error(`[createWidget] ${importCheck.errors.join("; ")}`);
  }

  if (config.inputComponentPath) {
    validateWidgetAccessibility(config.Name, config.inputComponentPath);
  }

  const version = importCheck.version || config.version || "1.0.0";
  const author = config.author || "SveltyCMS";

  // 1. Create the immutable widget definition once.
  // This now includes all the "Three Pillars" information.
  const widgetDefinition: WidgetDefinition = {
    widgetId: config.Name,
    Name: config.Name,
    Icon: config.Icon,
    Description: config.Description,
    version,
    author,
    sveltycms: config.sveltycms,
    metadata: {
      type: "core",
      version,
      author,
    },
    inputComponentPath: config.inputComponentPath || "",
    displayComponentPath: config.displayComponentPath || "",
    // validationSchema may be a function or a static schema. Keep as-is so other systems can call it.
    validationSchema: config.validationSchema as unknown as BaseSchema<
      unknown,
      unknown,
      BaseIssue<unknown>
    >,
    defaults: config.defaults,
    GuiFields: config.GuiSchema || ({} as Record<string, unknown>),
    aggregations: config.aggregations as WidgetDefinition["aggregations"],
    getTranslatablePaths: config.getTranslatablePaths,
    // json-render integration
    jsonRender: config.jsonRender,
    // Widget-level lifecycle hooks
    hooks: config.hooks,
    // ... other definition properties like GraphqlSchema
  };

  if (config.jsonRender) {
    // Automatically register this widget in the central json-render catalog
    registerForJsonRender(widgetDefinition);
  }

  // 2. Return the factory function that creates field instances.
  const widgetFactoryFunction = (fieldConfig: FieldConfig<TProps>): FieldInstance => {
    const fieldInstance: FieldInstance = {
      widget: widgetDefinition,
      label: fieldConfig.label, // Will be overridden by fieldConfig later if present
      db_fieldName: "", // Will be set below
      required: false, // Will be overridden by fieldConfig or config.defaults later
      translated: false, // Will be overridden by fieldConfig or config.defaults later
      width: undefined, // Will be overridden by fieldConfig or config.defaults later
      helper: undefined, // Will be overridden by fieldConfig or config.defaults later
      permissions: undefined, // Will be overridden by fieldConfig or config.defaults later
      modifyRequest: config.modifyRequest,
      modifyRequestBatch: config.modifyRequestBatch,
    } as FieldInstance; // Cast to FieldInstance to allow adding custom properties

    // 1. Apply defaults from config.defaults (for custom properties)
    if (config.defaults) {
      // logger.debug(`[WidgetFactory] Applying defaults for ${config.Name}`, { defaults: config.defaults });
      for (const key in config.defaults) {
        if (Object.hasOwn(config.defaults, key)) {
          const value = (config.defaults as Record<string, unknown>)[key];
          (fieldInstance as Record<string, unknown>)[key] = value;
        }
      }
    }

    // 2. Apply fieldConfig properties, overriding defaults and initial standard values
    for (const key in fieldConfig) {
      if (Object.hasOwn(fieldConfig, key)) {
        const value = (fieldConfig as Record<string, unknown>)[key];
        if (value !== undefined) {
          // Only apply if not undefined
          (fieldInstance as Record<string, unknown>)[key] = value;
        }
      }
    }

    // 3. Handle specific standard property defaults and generation after all merges
    fieldInstance.required = fieldInstance.required ?? false;
    fieldInstance.translated = fieldInstance.translated ?? false;
    if (!fieldInstance.db_fieldName && fieldInstance.label) {
      fieldInstance.db_fieldName = fieldInstance.label
        .toLowerCase()
        .replace(/\s+/g, "_")
        .replace(/[^a-z0-9_]/g, "");
    } else if (!fieldInstance.db_fieldName) {
      fieldInstance.db_fieldName = "unnamed_field";
    }

    return fieldInstance;
  };

  // 3. Attach metadata to the factory for compatibility with existing system
  widgetFactoryFunction.Name = config.Name;
  widgetFactoryFunction.Icon = config.Icon;
  widgetFactoryFunction.Description = config.Description;
  widgetFactoryFunction.version = version;
  widgetFactoryFunction.sveltycms = config.sveltycms;
  widgetFactoryFunction.author = author;
  widgetFactoryFunction.GuiSchema = config.GuiSchema;
  widgetFactoryFunction.GraphqlSchema = config.GraphqlSchema;
  widgetFactoryFunction.aggregations = config.aggregations as WidgetDefinition["aggregations"];
  widgetFactoryFunction.modifyRequest = config.modifyRequest;
  widgetFactoryFunction.modifyRequestBatch = config.modifyRequestBatch;
  widgetFactoryFunction.__inputComponentPath = config.inputComponentPath || "";
  widgetFactoryFunction.__displayComponentPath = config.displayComponentPath || "";
  widgetFactoryFunction.toString = () => "";

  // 4. Return the clean factory.
  return widgetFactoryFunction as WidgetFactory<TProps>;
}
