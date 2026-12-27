/**
 * @file src/plugins/webmcp/tools/content.ts
 * @description Client-side WebMCP content tools — registered with browser document.modelContext.
 *
 * Features:
 * - Browser CRUD, search, quality-scoring and collection schema tools over fetch()
 * - Client-safe: never imports server-only modules (headless tools live in content.server.ts)
 * - Draft-by-Default Airgap on all mutations
 * - No browser dependencies (no contentStore)
 */

import { clientJsonHeaders } from "@utils/security/client-csrf";
import { logger } from "@utils/logger";

// ── Internal model context (browser-only fallback) ───────────────
function getModelContext() {
  if (typeof window === "undefined") return undefined;
  return (window.document as any)?.modelContext;
}

// ── Register all content tools ───────────────────────────────────
export function registerContentTools(): void {
  // Client-side: fallback to browser modelContext
  const modelContext = getModelContext();
  if (!modelContext) return;

  // ── Get Collections (browser) ──────────────────────────────────
  modelContext.registerTool({
    name: "get_collections",
    description:
      "Returns all content collections with their schemas, field definitions, and AI agent instructions.",
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => {
      try {
        const res = await fetch("/api/collections", { credentials: "include" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err: any) {
        logger.error("[WebMCP] get_collections failed", { error: err });
        return {
          isError: true,
          content: [{ type: "text", text: err.message }],
        };
      }
    },
  });

  // ── Get Collection Schema & Agent Instructions (browser) ───────
  modelContext.registerTool({
    name: "get_collection_schema",
    description:
      "Get detailed schema, field definitions, and AI agent instructions for a specific collection.",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string", description: "The collection ID or name" },
      },
      required: ["collectionId"],
    },
    execute: async (params: any) => {
      try {
        const res = await fetch(`/api/collections/${params.collectionId}`, {
          credentials: "include",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err: unknown) {
        return formatError("[WebMCP] get_collection_schema failed", err);
      }
    },
  });

  // ── Get Agent Instructions (browser) ───────────────────────────
  modelContext.registerTool({
    name: "get_agent_instructions",
    description:
      "Get prompt instructions and business guidelines for AI agents working with content schemas.",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string", description: "Optional collection ID or name" },
      },
      required: [],
    },
    execute: async (params: any) => {
      try {
        const url = params?.collectionId
          ? `/api/collections/${params.collectionId}`
          : "/api/collections";
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err: unknown) {
        return formatError("[WebMCP] get_agent_instructions failed", err);
      }
    },
  });

  // ── List Entries (browser) ─────────────────────────────────────
  modelContext.registerTool({
    name: "list_entries",
    description: "List entries in a collection with pagination, sorting, and filtering.",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string" },
        limit: { type: "number", description: "Max: 100" },
        offset: { type: "number" },
        sortField: { type: "string" },
        sortDirection: { type: "string", enum: ["asc", "desc"] },
        status: { type: "string", enum: ["published", "draft", "all"] },
      },
      required: ["collectionId"],
    },
    execute: async (params: any) => {
      try {
        const safeLim = Math.min(Math.max(1, params.limit || 25), 100);
        const qs = new URLSearchParams({
          limit: String(safeLim),
          offset: String(Math.max(0, params.offset || 0)),
          sortField: params.sortField || "updatedAt",
          sortDirection: params.sortDirection || "desc",
          ...(params.status !== "all" ? { publicationFilter: params.status } : {}),
        });
        const res = await fetch(`/api/collections/${params.collectionId}?${qs}`, {
          credentials: "include",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err: unknown) {
        return formatError("[WebMCP] list_entries failed", err);
      }
    },
  });

  // ── Search Entries (browser) ───────────────────────────────────
  modelContext.registerTool({
    name: "search_entries",
    description: "Full-text search across collections.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        collections: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
    execute: async (params: any) => {
      try {
        const safeLim = Math.min(Math.max(1, params.limit || 25), 50);
        const qs = new URLSearchParams({
          q: params.query,
          limit: String(safeLim),
        });
        if (params.collections) qs.set("collections", params.collections);
        const res = await fetch(`/api/collections/search?${qs}`, {
          credentials: "include",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err: unknown) {
        return formatError("[WebMCP] search_entries failed", err);
      }
    },
  });

  // ── Create Entry (browser) ─────────────────────────────────────
  modelContext.registerTool({
    name: "create_entry",
    description: "Create a new entry. ALWAYS saves as 'draft'.",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string" },
        data: { type: "object" },
      },
      required: ["collectionId", "data"],
    },
    execute: async (params: any) => {
      try {
        const safeData = { ...params.data, status: "draft" };
        const res = await fetch(`/api/collections/${params.collectionId}`, {
          method: "POST",
          headers: clientJsonHeaders(),
          body: JSON.stringify(safeData),
          credentials: "include",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const responseData = await res.json();
        return {
          content: [
            {
              type: "text",
              text: `Success: Entry created in DRAFT mode. ${JSON.stringify(responseData)}`,
            },
          ],
        };
      } catch (err: unknown) {
        return formatError("[WebMCP] create_entry failed", err);
      }
    },
  });

  // ── Get Entry (browser) ────────────────────────────────────────
  modelContext.registerTool({
    name: "get_entry",
    description: "Retrieve a single content entry.",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string" },
        entryId: { type: "string" },
      },
      required: ["collectionId", "entryId"],
    },
    execute: async (params: any) => {
      try {
        const res = await fetch(`/api/collections/${params.collectionId}/${params.entryId}`, {
          credentials: "include",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err: unknown) {
        return formatError("[WebMCP] get_entry failed", err);
      }
    },
  });

  // ── Update Entry (browser) ─────────────────────────────────────
  modelContext.registerTool({
    name: "update_entry",
    description: "Update an existing entry. ALWAYS forces status to 'draft'.",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string" },
        entryId: { type: "string" },
        data: { type: "object" },
      },
      required: ["collectionId", "entryId", "data"],
    },
    execute: async (params: any) => {
      try {
        const safeData = { ...params.data, status: "draft" };
        const res = await fetch(`/api/collections/${params.collectionId}/${params.entryId}`, {
          method: "PATCH",
          headers: clientJsonHeaders(),
          body: JSON.stringify(safeData),
          credentials: "include",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const responseData = await res.json();
        return {
          content: [
            {
              type: "text",
              text: `Success: Entry updated and set to DRAFT. ${JSON.stringify(responseData)}`,
            },
          ],
        };
      } catch (err: unknown) {
        return formatError("[WebMCP] update_entry failed", err);
      }
    },
  });

  // ── Delete Entry (browser) ─────────────────────────────────────
  modelContext.registerTool({
    name: "delete_entry",
    description: "Soft-delete an entry (moves to Trash).",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string" },
        entryId: { type: "string" },
      },
      required: ["collectionId", "entryId"],
    },
    execute: async (params: any) => {
      try {
        const res = await fetch(`/api/collections/${params.collectionId}/${params.entryId}`, {
          method: "DELETE",
          headers: clientJsonHeaders(),
          credentials: "include",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const responseData = await res.json();
        return {
          content: [
            {
              type: "text",
              text: `Success: Entry moved to Trash. ${JSON.stringify(responseData)}`,
            },
          ],
        };
      } catch (err: unknown) {
        return formatError("[WebMCP] delete_entry failed", err);
      }
    },
  });

  // ── Score Content (browser) ────────────────────────────────────
  modelContext.registerTool({
    name: "score_content",
    description: "AI-powered content quality scoring.",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string" },
        entryId: { type: "string" },
      },
      required: ["collectionId", "entryId"],
    },
    execute: async (params: any) => {
      try {
        const res = await fetch(`/api/collections/${params.collectionId}/${params.entryId}`, {
          credentials: "include",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const entryData = await res.json();
        const content = entryData.data || entryData;

        const scoreRes = await fetch("/api/ai/score", {
          method: "POST",
          headers: clientJsonHeaders(),
          body: JSON.stringify({
            content,
            collectionName: params.collectionId,
          }),
          credentials: "include",
        });

        if (!scoreRes.ok) {
          return {
            content: [
              {
                type: "text",
                text: `Content retrieved but AI scoring unavailable. ${JSON.stringify(content)}`,
              },
            ],
          };
        }
        const scoreData = await scoreRes.json();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ entry: content, quality: scoreData }, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return formatError("[WebMCP] score_content failed", err);
      }
    },
  });
}

// ── Error formatting helper ──────────────────────────────────────
function formatError(tag: string, err: unknown) {
  logger.error(tag, { error: err });
  return {
    isError: true,
    content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
  };
}
