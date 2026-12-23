/**
 * @file src/plugins/smart-importer/collection-scaffold.ts
 * @description Auto-provisions content collections from migration field mappings.
 *
 * Follows the Collection Builder pipeline: TS schema file → compile → refresh → createModel.
 */

import fs from "node:fs";
import path from "node:path";
import { logger } from "@utils/logger";
import type { Schema } from "@src/content/types";
import type { BaseQueryOptions, DatabaseId } from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { getSchemaPath } from "@src/content/first-collection";
import type { MappingFieldInput } from "./schema-preview";
import { buildProposedFieldsFromMappings } from "./schema-preview";
import { normalizeCollectionId } from "./infer-collection";
import { lazyModule } from "@utils/lazy-module";

const loadEngineServerModule = /* @__PURE__ */ lazyModule(
  () => import("@src/content/engine.server"),
);

const loadContentModule = /* @__PURE__ */ lazyModule(() => import("@src/content/index.server"));

export { normalizeCollectionId };

/** Map importer field types to SveltyCMS widget definitions */
export function importTypeToWidget(type: string): {
  Name: string;
  fieldType: string;
} {
  switch (type.toLowerCase()) {
    case "richtext":
    case "rich":
      return { Name: "RichText", fieldType: "string" };
    case "media":
    case "image":
      return { Name: "MediaUpload", fieldType: "string" };
    case "date":
    case "datetime":
      return { Name: "DateTime", fieldType: "string" };
    case "number":
      return { Name: "Number", fieldType: "number" };
    case "relation":
      return { Name: "Relation", fieldType: "string" };
    case "taxonomy":
    case "tags":
    case "tag":
      return { Name: "Tags", fieldType: "string" };
    case "select":
    case "status":
      return { Name: "Select", fieldType: "string" };
    case "boolean":
      return { Name: "Boolean", fieldType: "boolean" };
    default:
      return { Name: "Input", fieldType: "string" };
  }
}

function humanizeFieldName(name: string): string {
  return name
    .replace(/([A-Z])/g, " $1")
    .replace(/[_-]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/** Build a SveltyCMS Schema from wizard mappings */
export function buildCollectionSchemaFromMappings(
  collectionId: string,
  mappings: MappingFieldInput[],
  sourcePlatform: string,
): Schema {
  const proposed = buildProposedFieldsFromMappings(mappings);
  const fields: Schema["fields"] = [];

  for (const [fieldName, meta] of Object.entries(proposed)) {
    const widget = importTypeToWidget(meta.type);
    fields.push({
      db_fieldName: fieldName,
      name: fieldName,
      label: humanizeFieldName(fieldName),
      widget: { Name: widget.Name },
      type: widget.fieldType,
      required: fieldName === "title",
    });
  }

  const displayName = collectionId
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

  return {
    _id: collectionId,
    name: displayName,
    slug: collectionId,
    icon: "mdi:database-import-outline",
    status: "publish",
    description: `Auto-scaffolded from ${sourcePlatform} migration`,
    path: getSchemaPath({ _id: collectionId, slug: collectionId }),
    fields,
  };
}

/** Generate a collection TypeScript source file (hybrid code/GUI sync) */
export function generateCollectionSourceFile(schema: Schema, displayPath: string): string {
  return `/**
 * @file ${displayPath}
 * @description Auto-scaffolded by Smart Importer migration wizard
 *
 * Features:
 * - auto-provisioned from import field mappings
 * - editable in Collection Builder like any GUI-created collection
 */

import type { Schema } from '@src/content/types';
import { lazyModule } from "@utils/lazy-module";

export const schema = ${JSON.stringify(schema, null, "\t")} as Schema;
`;
}

export interface ProvisionCollectionResult {
  created: boolean;
  collectionId: string;
  fieldCount: number;
  filePath?: string;
}

/**
 * Provision a collection when missing: write TS schema, compile, refresh, createModel.
 */
export async function provisionCollectionFromMappings(
  dbAdapter: unknown,
  tenantId: string | null | undefined,
  collectionName: string,
  mappings: MappingFieldInput[],
  sourcePlatform: string,
): Promise<ProvisionCollectionResult> {
  const collectionId = normalizeCollectionId(collectionName);
  const { contentSystem } = await loadContentModule();
  const existing = contentSystem.getCollection(collectionId, tenantId ?? null);

  if (existing?.fields?.length) {
    return {
      created: false,
      collectionId,
      fieldCount: existing.fields.length,
    };
  }

  const schema = buildCollectionSchemaFromMappings(collectionId, mappings, sourcePlatform);
  const { getCollectionDisplayPath, getCollectionFilePath } = await import("@utils/tenant.server");
  const displayPath = getCollectionDisplayPath(collectionId, tenantId ?? null);
  const filePath = getCollectionFilePath(collectionId, tenantId ?? null);

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, generateCollectionSourceFile(schema, displayPath), "utf-8");
  }

  const { markFileDirty } = await loadEngineServerModule();
  const { compile } = await import("@src/utils/compilation/compile");
  markFileDirty(filePath);
  await compile({ logger, tenantId: tenantId ?? null });
  await contentSystem.refresh(tenantId ?? null);

  const adapter = dbAdapter as {
    collection?: {
      createModel?: (s: Schema, force?: boolean, opts?: BaseQueryOptions) => Promise<void>;
    };
  };
  if (adapter?.collection?.createModel) {
    try {
      // Keep the real tenant for tenant-scoped callers; boot/CLI/global paths
      // without a tenant use the branded plugin system scope (creating the
      // physical model is a system DDL operation, not a tenant data write).
      const createOptions: BaseQueryOptions = tenantId
        ? { tenantId: tenantId as DatabaseId }
        : { ...withSystemScope("plugin") };
      await adapter.collection.createModel(schema, false, createOptions);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("already exists") && !msg.includes("duplicate")) {
        throw err;
      }
    }
  }

  logger.info(
    `[SmartImporter] Provisioned collection "${collectionId}" with ${schema.fields.length} fields`,
  );

  return {
    created: true,
    collectionId,
    fieldCount: schema.fields.length,
    filePath,
  };
}

/** Ensure target collection exists before import; provisions when missing */
export async function ensureTargetCollectionProvisioned(
  dbAdapter: unknown,
  tenantId: string | null | undefined,
  targetCollection: string,
  mappings: MappingFieldInput[],
  sourcePlatform: string,
): Promise<ProvisionCollectionResult> {
  const collectionId = normalizeCollectionId(targetCollection);
  const { contentSystem } = await loadContentModule();
  if (contentSystem.getCollection(collectionId, tenantId ?? null)) {
    return { created: false, collectionId, fieldCount: 0 };
  }
  return provisionCollectionFromMappings(
    dbAdapter,
    tenantId,
    collectionId,
    mappings,
    sourcePlatform,
  );
}
