/**
 * @file src/routes/(app)/config/collectionbuilder/collectionbuilder.remote.ts
 * @description Collection Builder Remote Functions — mutating `command` wrappers.
 *
 * Writes must be commands (not queries) so they are never GET-cached and always
 * post a body. Server logic lives in collectionbuilder.server.ts.
 */

import { command, getRequestEvent, query } from "$app/server";
import { lazyModule } from "@utils/lazy-module";
import * as v from "valibot";
import type { ContentNodeOperation } from "@src/content/types";
import type { SchemaIngestionInput } from "./schema-ingestion";

const loadCollectionBuilderServer = /* @__PURE__ */ lazyModule(
  () => import("./collectionbuilder.server"),
);

const saveContentStructureSchema = v.array(v.looseObject({ type: v.string() }));
const presetIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const duplicateCollectionSchema = v.object({
  originalName: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  newName: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
});
const ingestSchemaInputSchema = v.looseObject({});

export const saveContentStructure = command(saveContentStructureSchema, async (operations) => {
  const { saveContentStructure: fn } = await loadCollectionBuilderServer();
  return fn(getRequestEvent(), operations as unknown as ContentNodeOperation[]);
});

export const installTemplateCollections = command(presetIdSchema, async (presetId) => {
  const { installTemplateCollections: fn } = await loadCollectionBuilderServer();
  return fn(getRequestEvent(), presetId);
});

export const duplicateCollection = command(duplicateCollectionSchema, async (input) => {
  const { duplicateCollection: fn } = await loadCollectionBuilderServer();
  return fn(getRequestEvent(), input);
});

/**
 * Read-only server function: reverse-engineer SQL DDL / JSON into a collection
 * schema. Parsing runs server-side so relations resolve against the live
 * collection list.
 */
export const ingestSchema = query(ingestSchemaInputSchema, async (input) => {
  const { parseSchemaIngestion: fn } = await loadCollectionBuilderServer();
  return fn(getRequestEvent(), input as unknown as SchemaIngestionInput);
});
