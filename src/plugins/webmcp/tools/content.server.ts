/**
 * @file src/plugins/webmcp/tools/content.server.ts
 * @description Server-side (headless) WebMCP content tools — operate on the db adapter via LocalCMS.
 *
 * Features:
 * - Registers get_collections / get_collection_schema / get_agent_instructions / list_entries / create_entry
 * - Schema-resolution allowlist blocks protected and unregistered collections
 * - Draft-by-Default Airgap on create_entry
 * - Routes entry reads/writes through LocalCMS so field redaction and tenant scoping apply
 * - Server-only: imported by server boot (init.server.ts) and tests, never by client code
 */

import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";
import type { Schema } from "@src/content/types";
import { PROTECTED_COLLECTIONS } from "../../protected-collections";
import { lazyModule } from "@utils/lazy-module";
import { logger } from "@utils/logger";
import {
  readOptionalNumberArgument,
  readOptionalStringArgument,
  readRequiredObjectArgument,
  readRequiredStringArgument,
  registerServerTool,
  syncHeadlessToolBag,
} from "../tool-registry";

const loadLocalCmsModule = /* @__PURE__ */ lazyModule(() => import("@src/services/sdk"));

// ── Server-side tools using DB adapter directly ──────────────────
export function registerServerTools(db: IDBAdapter): void {
  logger.info("[WebMCP] Registering server-side content tools with db adapter...");

  // These tools are available for headless server-side MCP gateways.
  // In production, they would be registered with an MCP server framework
  // (e.g., @modelcontextprotocol/sdk). Here we define the tool contracts.

  type SchemaMeta = Schema & {
    instructions?: string;
    agentInstructions?: string;
  };
  type FieldMeta = Record<string, unknown> & {
    name?: string;
    label?: string;
    type?: unknown;
    widget?: unknown;
    required?: boolean;
    instructions?: string;
    agentInstructions?: string;
  };

  const asSchemaList = (value: unknown): SchemaMeta[] =>
    Array.isArray(value) ? (value as SchemaMeta[]) : [];
  const asFieldList = (value: unknown): FieldMeta[] =>
    Array.isArray(value) ? (value as FieldMeta[]) : [];
  const readSuccessData = (result: unknown): unknown => {
    if (!result || typeof result !== "object" || !("success" in result)) return undefined;
    const envelope = result as { success?: unknown; data?: unknown };
    return envelope.success ? envelope.data : undefined;
  };
  const readResultValue = (result: unknown): unknown => {
    if (result && typeof result === "object" && "success" in result) {
      const envelope = result as { success?: unknown; data?: unknown };
      return envelope.success ? envelope.data : undefined;
    }
    return result;
  };
  const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  // get_collections — server
  async function getCollections(tenantId?: DatabaseId | null) {
    try {
      const result = await db.collection.listSchemas(tenantId ?? undefined);
      const collections = asSchemaList(readSuccessData(result));
      return {
        collections: collections.map((c) => ({
          id: c._id,
          name: c.name,
          label: c.label,
          description: c.description,
          instructions: c.instructions || c.agentInstructions,
          fields: asFieldList(c.fields).map((f) => ({
            name: f.name || f.label,
            type: f.type || f.widget,
            required: f.required,
            instructions: f.instructions || f.agentInstructions,
            ...f,
          })),
        })),
      };
    } catch (err: unknown) {
      logger.error("[WebMCP] headless get_collections failed", { error: err });
      return { error: errorMessage(err) };
    }
  }

  // get_collection_schema — server
  async function getCollectionSchema(collectionId: string, tenantId?: DatabaseId | null) {
    try {
      const result = await db.collection.getSchema(collectionId, tenantId ?? undefined);
      const schema = readResultValue(result) as SchemaMeta | undefined;
      if (!schema) {
        return { error: `Collection '${collectionId}' not found` };
      }
      return {
        collectionId: schema._id || schema.name,
        name: schema.name,
        label: schema.label,
        description: schema.description,
        instructions: schema.instructions || schema.agentInstructions,
        fields: schema.fields,
        singleton: schema.singleton,
        status: schema.status,
      };
    } catch (err: unknown) {
      logger.error("[WebMCP] headless get_collection_schema failed", { collectionId, error: err });
      return { error: errorMessage(err) };
    }
  }

  // get_agent_instructions — server
  async function getAgentInstructions(collectionId?: string, tenantId?: DatabaseId | null) {
    try {
      const result = await db.collection.listSchemas(tenantId ?? undefined);
      const list = asSchemaList(readSuccessData(result));

      if (collectionId) {
        const target = list.find((c) => c._id === collectionId || c.name === collectionId);
        if (!target) return { error: `Collection '${collectionId}' not found` };
        return {
          collection: target.name,
          instructions:
            target.instructions ||
            target.agentInstructions ||
            "No custom agent instructions declared for this collection.",
          fieldInstructions: asFieldList(target.fields)
            .filter((f) => f.instructions || f.agentInstructions)
            .map((f) => ({
              field: f.name || f.label,
              instructions: f.instructions || f.agentInstructions,
            })),
        };
      }

      return {
        instructions: list.map((c) => ({
          collection: c.name,
          instructions: c.instructions || c.agentInstructions || null,
          fieldInstructions: asFieldList(c.fields)
            .filter((f) => f.instructions || f.agentInstructions)
            .map((f) => ({
              field: f.name || f.label,
              instructions: f.instructions || f.agentInstructions,
            })),
        })),
      };
    } catch (err: unknown) {
      logger.error("[WebMCP] headless get_agent_instructions failed", { error: err });
      return { error: errorMessage(err) };
    }
  }

  async function resolveRegisteredSchema(
    collectionId: string,
    tenantId?: DatabaseId | null,
  ): Promise<{ ok: true; schema: Schema; resolvedId: string } | { ok: false; error: string }> {
    const trimmed = String(collectionId ?? "").trim();
    const normalized = trimmed.toLowerCase();
    if (!normalized || PROTECTED_COLLECTIONS.has(normalized)) {
      return {
        ok: false,
        error: `Collection '${collectionId}' is protected and cannot be accessed via WebMCP.`,
      };
    }

    let schema: Schema | null = null;
    if (typeof db.collection?.getSchema === "function") {
      const direct = await db.collection.getSchema(trimmed, tenantId ?? undefined);
      const candidate =
        direct && typeof direct === "object" && "success" in direct
          ? (direct as { success: boolean; data?: Schema | null }).success
            ? ((direct as { data?: Schema | null }).data ?? null)
            : null
          : (direct as Schema | null);
      if (candidate && typeof candidate === "object") {
        schema = candidate;
      }
    }

    if (!schema && typeof db.collection?.listSchemas === "function") {
      const listed = await db.collection.listSchemas(tenantId ?? undefined);
      const schemas =
        listed && typeof listed === "object" && "success" in listed && listed.success
          ? ((listed as { data?: Schema[] }).data ?? [])
          : [];
      if (Array.isArray(schemas)) {
        schema =
          schemas.find(
            (c) =>
              c._id === trimmed ||
              c.name === trimmed ||
              String(c._id ?? "").toLowerCase() === normalized ||
              String(c.name ?? "").toLowerCase() === normalized,
          ) ?? null;
      }
    }

    if (!schema) {
      return {
        ok: false,
        error: `Collection '${collectionId}' is not a registered content collection.`,
      };
    }

    const schemaIdLower = String(schema._id ?? "").toLowerCase();
    const schemaNameLower = String(schema.name ?? "").toLowerCase();
    if (PROTECTED_COLLECTIONS.has(schemaIdLower) || PROTECTED_COLLECTIONS.has(schemaNameLower)) {
      return {
        ok: false,
        error: `Collection '${collectionId}' is protected and cannot be accessed via WebMCP.`,
      };
    }

    return {
      ok: true,
      schema,
      resolvedId: String(schema._id || schema.name),
    };
  }

  let cachedCms: import("@src/services/sdk").LocalCMS | null = null;
  async function getWebMcpCms() {
    if (cachedCms) return cachedCms;
    const { LocalCMS } = await loadLocalCmsModule();
    const contentSystemBridge = {
      async getCollection(id: string, tenantId?: DatabaseId | null) {
        const res = await resolveRegisteredSchema(id, tenantId);
        return res.ok ? res.schema : null;
      },
      async getCollections(tenantId?: DatabaseId | null) {
        if (typeof db.collection?.listSchemas !== "function") return [];
        const listed = await db.collection.listSchemas(tenantId ?? undefined);
        const schemas =
          listed && typeof listed === "object" && "success" in listed && listed.success
            ? ((listed as { data?: Schema[] }).data ?? [])
            : [];
        return Array.isArray(schemas) ? schemas : [];
      },
    };
    cachedCms = new LocalCMS(db, contentSystemBridge);
    return cachedCms;
  }

  // list_entries — server
  async function listEntries(
    collectionId: string,
    opts: {
      limit?: number;
      offset?: number;
      sortField?: string;
      sortDirection?: string;
      status?: string;
    } = {},
    tenantId?: DatabaseId | null,
    actorId?: string,
  ) {
    try {
      const resolved = await resolveRegisteredSchema(collectionId, tenantId);
      if (!resolved.ok) {
        return { success: false, message: resolved.error };
      }

      const filter: Record<string, unknown> = {};
      if (opts.status && opts.status !== "all") {
        filter.status = opts.status;
      }

      const cms = await getWebMcpCms();
      const limit = Math.min(opts.limit || 25, 100);
      const offset = opts.offset || 0;
      const webMcpActor = {
        _id: actorId || "webmcp-agent",
        role: "webmcp",
        isAdmin: false,
      };
      const result = await cms.collections.find(resolved.resolvedId, {
        filter,
        limit,
        offset,
        sort: opts.sortField
          ? { [opts.sortField]: (opts.sortDirection as "asc" | "desc") || "desc" }
          : { updatedAt: "desc" },
        includeTotal: false,
        bypassCache: true,
        user: webMcpActor,
        ...(tenantId ? { tenantId } : {}),
      });
      return result;
    } catch (err: unknown) {
      logger.error("[WebMCP] headless list_entries failed", {
        collectionId,
        error: err,
      });
      return { success: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  // create_entry — server (Draft-by-Default)
  async function createEntry(
    collectionId: string,
    data: Record<string, unknown>,
    tenantId?: DatabaseId | null,
    actorId?: string,
  ) {
    try {
      const resolved = await resolveRegisteredSchema(collectionId, tenantId);
      if (!resolved.ok) {
        return { success: false, message: resolved.error };
      }

      const safeData: Record<string, unknown> = { ...data, status: "draft" };
      // Defense in depth: the token tenant wins even on adapters/paths where a
      // payload-supplied tenantId would otherwise be persisted verbatim.
      delete safeData.tenantId;
      delete safeData.tenant_id;

      const cms = await getWebMcpCms();
      const webMcpActor = {
        _id: actorId || "webmcp-agent",
        role: "webmcp",
        isAdmin: false,
      };
      const result = await cms.collections.create(resolved.resolvedId, safeData, {
        user: webMcpActor,
        ...(tenantId ? { tenantId } : {}),
      });
      return result;
    } catch (err: unknown) {
      logger.error("[WebMCP] headless create_entry failed", {
        collectionId,
        error: err,
      });
      return { success: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  // Register tool contracts with metadata so headless gateways can discover
  // tools search-first (see tool-registry.ts).
  registerServerTool({
    name: "get_collections",
    description:
      "List all content collections with their schemas, fields, and AI agent instructions",
    capability: "read",
    parameters: {},
    required: [],
    invoke: (_args, context) => getCollections(context.tenantId),
    handler: getCollections,
  });
  registerServerTool({
    name: "get_collection_schema",
    description:
      "Get detailed schema, field definitions, validations, and AI agent instructions for a specific collection",
    capability: "read",
    parameters: {
      collectionId: "The collection id or name to fetch schema for",
    },
    required: ["collectionId"],
    invoke: (args, context) =>
      getCollectionSchema(readRequiredStringArgument(args, "collectionId"), context.tenantId),
    handler: getCollectionSchema,
  });
  registerServerTool({
    name: "get_agent_instructions",
    description:
      "Get natural-language prompt instructions and field rules for AI agents working with collections",
    capability: "read",
    parameters: {
      collectionId: "Optional collection id or name to get specific instructions for",
    },
    invoke: (args, context) =>
      getAgentInstructions(readOptionalStringArgument(args, "collectionId"), context.tenantId),
    handler: getAgentInstructions,
  });
  registerServerTool({
    name: "list_entries",
    description:
      "List content entries of a collection with optional limit, offset, sort and status filter",
    capability: "read",
    parameters: {
      collectionId: "The collection id or name to list entries from",
      limit: { type: "number", description: "Max entries to return (capped at 100)" },
      offset: { type: "number", description: "Pagination offset" },
      sortField: "Field to sort by (default updatedAt)",
      sortDirection: { type: "string", enum: ["asc", "desc"], description: "Sort direction" },
      status: "Filter by status (e.g. published, draft)",
    },
    required: ["collectionId"],
    invoke: (args, context) =>
      listEntries(
        readRequiredStringArgument(args, "collectionId"),
        {
          limit: readOptionalNumberArgument(args, "limit"),
          offset: readOptionalNumberArgument(args, "offset"),
          sortField: readOptionalStringArgument(args, "sortField"),
          sortDirection: readOptionalStringArgument(args, "sortDirection"),
          status: readOptionalStringArgument(args, "status"),
        },
        context.tenantId,
        String(context.apiKey?.userId ?? context.apiKey?._id ?? "webmcp-agent"),
      ),
    handler: listEntries,
  });
  registerServerTool({
    name: "create_entry",
    description: "Create a new content entry as draft (Draft-by-Default airgap)",
    capability: "write",
    parameters: {
      collectionId: "The collection id or name to create the entry in",
      data: {
        type: "object",
        description: "Entry payload; status is forced to draft",
        additionalProperties: true,
      },
    },
    required: ["collectionId", "data"],
    invoke: (args, context) =>
      createEntry(
        readRequiredStringArgument(args, "collectionId"),
        readRequiredObjectArgument(args, "data"),
        context.tenantId,
        String(context.apiKey?.userId ?? context.apiKey?._id ?? "webmcp-agent"),
      ),
    handler: createEntry,
  });

  // Publish handlers + metadata catalog to the headless gateway globals
  syncHeadlessToolBag();
}
