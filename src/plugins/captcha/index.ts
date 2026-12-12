/**
 * @file src/plugins/captcha/index.ts
 * @description Optional CAPTCHA / anti-spam plugin for public form submissions.
 *
 * The public `/api/forms/:collection` sink verifies a provider token only when
 * this plugin is enabled *and* a provider is configured; otherwise the existing
 * honeypot-only behaviour is preserved. The provider secret is a settings
 * `secret` field, never a client-visible config value.
 *
 * ### Features:
 * - Cloudflare Turnstile and hCaptcha providers
 * - Server-to-server siteverify with a 5 s timeout
 * - Fail-closed decisions on missing tokens, network errors and invalid tokens
 * - Config-grid admin tile linking to the plugin settings surface
 */

import { definePlugin } from "../define-plugin";

export const captchaPlugin = definePlugin({
  metadata: {
    id: "captcha",
    name: "Spam Protection",
    version: "1.0.0",
    description:
      "Protects public form submissions with Cloudflare Turnstile or hCaptcha. Disabled by default — forms keep their built-in honeypot until a provider is configured.",
    author: "SveltyCMS",
    icon: "mdi:shield-lock-outline",
    enabled: false,
    category: "security",
    capabilities: ["network:fetch", "settings:read"],
  },
  config: {
    public: {
      provider: "none",
      siteKey: "",
    },
    private: {
      secretKey: "",
    },
  },
  parts: [
    {
      type: "settings",
      declaration: {
        label: "Spam Protection",
        description:
          "Verify a provider token before accepting public form submissions. Leave the provider at `none` to keep honeypot-only behaviour.",
        fields: [
          {
            type: "string",
            name: "provider",
            label: "CAPTCHA provider",
            list: ["none", "turnstile", "hcaptcha"],
            default: "none",
          },
          {
            type: "string",
            name: "siteKey",
            label: "Site key (public)",
            placeholder: "0x4AAAAAAA…",
          },
          {
            type: "secret",
            name: "secretKey",
            label: "Secret key",
            description:
              "Server-only. AES-256-GCM encrypted at rest and never sent to the browser.",
          },
        ],
        // A provider without keys would pass per-field validation (a secret may
        // be blank to mean "keep existing") and then reject every public form
        // submission at runtime. Reject the half-configured save instead.
        validate: (values) => {
          const provider = typeof values.provider === "string" ? values.provider : "none";
          if (provider === "none") return [];
          const issues: { field: string; message: string }[] = [];
          if (!values.siteKey) {
            issues.push({
              field: "siteKey",
              message: "A site key is required when a CAPTCHA provider is selected.",
            });
          }
          if (!values.secretKey) {
            issues.push({
              field: "secretKey",
              message: "A secret key is required when a CAPTCHA provider is selected.",
            });
          }
          return issues;
        },
      },
    },
    {
      type: "adminTool",
      tools: [
        {
          id: "captcha-config-tile",
          label: "Spam Protection",
          icon: "mdi:shield-lock-outline",
          zone: "config",
          order: 40,
          requiredCapabilities: ["admin"],
          component: () => import("./ui/config-tile.svelte").then((m) => m.default),
        },
      ],
    },
  ],
});
