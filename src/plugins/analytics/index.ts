/**
 * @file src/plugins/analytics/index.ts
 * @description Consent-aware web analytics plugin (GA4 / Plausible).
 *
 * The plugin only ships configuration and an admin tile. Rendering is done by
 * `ui/analytics-loader.svelte`, which injects the provider script *after* the
 * cookie-consent plugin reports analytics consent. No script, cookie, or network
 * request is created before that signal.
 *
 * ### Features:
 * - GA4 and Plausible provider settings
 * - Fail-closed identifier validation (nothing loads with an invalid id/domain)
 * - Consent-gated loader with nonce-aware, CSP-safe script injection
 * - Config-grid admin tile linking to the plugin settings surface
 */

import { definePlugin } from "../define-plugin";

export const analyticsPlugin = definePlugin({
  metadata: {
    id: "analytics",
    name: "Web Analytics",
    version: "1.0.0",
    description:
      "Consent-aware Google Analytics 4 or Plausible loader. The provider script is injected only after the visitor grants analytics consent through the Cookie Consent Manager.",
    author: "SveltyCMS",
    icon: "mdi:chart-arc",
    enabled: false,
    category: "analytics",
    capabilities: ["settings:read"],
  },
  config: {
    public: {
      provider: "ga4",
      measurementId: "",
      domain: "",
    },
  },
  parts: [
    {
      type: "settings",
      declaration: {
        label: "Web Analytics",
        description:
          "Choose a provider and public measurement target. The loader stays inert until analytics consent is granted.",
        fields: [
          {
            type: "string",
            name: "provider",
            label: "Provider",
            list: ["ga4", "plausible"],
            default: "ga4",
          },
          {
            type: "string",
            name: "measurementId",
            label: "GA4 measurement ID",
            placeholder: "G-XXXXXXXXXX",
            description: "Required for GA4. Format: G- followed by letters/digits.",
          },
          {
            type: "string",
            name: "domain",
            label: "Plausible domain",
            placeholder: "example.com",
            description: "Required for Plausible. The site domain without protocol or path.",
          },
        ],
      },
    },
    {
      type: "adminTool",
      tools: [
        {
          id: "analytics-config-tile",
          label: "Web Analytics",
          icon: "mdi:chart-arc",
          zone: "config",
          order: 50,
          requiredCapabilities: ["admin"],
          component: () => import("./ui/config-tile.svelte").then((m) => m.default),
        },
      ],
    },
  ],
});
