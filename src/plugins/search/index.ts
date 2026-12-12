/**
 * @file src/plugins/search/index.ts
 * @description Site Search plugin definition — a free, native search surface that
 * composes the existing content data layer instead of adding a search engine.
 *
 * Public search is the one intentional unauthenticated read: `GET /api/plugins/search`
 * runs a tenant-scoped, published-only query over the configured collection
 * allowlist. Operator configuration lives in the core plugin settings form
 * (allowlist, searchable fields, result cap) and the admin config grid tile.
 *
 * ### Features:
 * - `GET /api/plugins/search` public route (declared deliberately)
 * - Declarative settings part (collections, fields, `maxResults` 1..50)
 * - `config_grid` admin tile
 * - Server-only handler is imported lazily behind `import.meta.env.SSR`
 */

import { definePlugin } from "../define-plugin";
import type { PluginPart } from "../types";
import { SEARCH_SETTINGS_DECLARATION } from "./settings";

// The route is server-only. Guarding it with the compile-time SSR flag keeps
// `search.server.ts` (database + rate limiter) out of the browser graph; the
// handler still lazy-imports it so route discovery never pays the query cost.
const serverParts: PluginPart[] = import.meta.env.SSR
  ? [
      {
        type: "route",
        routes: [
          {
            path: "/api/plugins/search",
            method: "GET",
            requiredCapabilities: "public",
            handler: async (event) => {
              const { handleSearchRequest } = await import("./search.server");
              return handleSearchRequest(event);
            },
          },
        ],
      },
    ]
  : [];

export const searchPlugin = definePlugin({
  metadata: {
    id: "search",
    name: "Site Search",
    version: "1.0.0",
    description:
      "Free native site search over published content, scoped to an operator-defined collection allowlist with a bounded result cap.",
    author: "SveltyCMS",
    icon: "mdi:file-search-outline",
    enabled: false,
    category: "content",
    capabilities: ["db:read", "settings:read"],
  },
  parts: [
    ...serverParts,
    {
      type: "settings",
      declaration: SEARCH_SETTINGS_DECLARATION,
    },
  ],
  ui: {
    slots: [
      {
        id: "search-config-tile",
        zone: "config_grid",
        position: 18,
        component: () => import("./ui/config-tile.svelte").then((m) => m.default),
        permissions: ["admin"],
        props: { pluginId: "search" },
        condition: (ctx: { pluginStates?: Record<string, boolean> }) =>
          ctx?.pluginStates?.["search"] ?? true,
      },
    ],
  },
});
