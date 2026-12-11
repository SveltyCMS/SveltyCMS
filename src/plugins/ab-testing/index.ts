/**
 * @file src/plugins/ab-testing/index.ts
 * @description A/B Testing plugin for SveltyCMS — always-valid experimentation
 * with a portable ledger, consent-gated exposure and guardrail auto-pause.
 *
 * This client-safe entry holds metadata, defaults and UI slots. The server-merged
 * parts (schemas, settings, capabilities, routes, migrations) live in
 * `index.server.ts`; the admin UI is a config tile that opens a workspace slot.
 *
 * ### Features:
 * - Block/placement experiments with deterministic sticky assignment
 * - Always-valid confidence sequences (safe to look every day)
 * - Adapter-portable ledger (SQLite / PostgreSQL / MariaDB / MongoDB)
 * - Consent-gated exposure and HMAC-signed assignment/goal tickets
 * - Guardrail auto-pause (error rate + p95 latency)
 * - Tenant-scoped throughout; native RBAC
 */

import { definePlugin } from "../define-plugin";

export const abTestingPlugin = definePlugin({
  metadata: {
    id: "ab-testing",
    name: "A/B Testing",
    version: "1.1.0",
    description:
      "Always-valid A/B and split tests for blocks and placements, with a database-portable ledger, consent-gated exposure, signed assignment tickets and guardrail auto-pause.",
    author: "SveltyCMS",
    icon: "mdi:ab-testing",
    enabled: false,
    category: "analytics",
    capabilities: ["db:read", "db:write", "settings:read", "event:subscribe"],
  },
  config: {
    public: {
      consentCookieName: "ab-consent",
    },
    private: {
      signingSecret: "",
    },
  },
  ui: {
    slots: [
      {
        id: "ab-testing-config-tile",
        zone: "config_grid",
        position: 16,
        component: () => import("./ui/config-tile.svelte").then((m) => m.default),
        permissions: ["admin"],
        props: { pluginId: "ab-testing" },
        condition: (ctx: { pluginStates?: Record<string, boolean> }) =>
          ctx?.pluginStates?.["ab-testing"] ?? true,
      },
      {
        id: "ab-testing-workspace",
        zone: "plugin_workspace",
        position: 0,
        component: () => import("./ui/workspace.svelte").then((m) => m.default),
        permissions: ["admin"],
        condition: (ctx: { activePluginId?: string }) => ctx?.activePluginId === "ab-testing",
      },
    ],
  },
});
