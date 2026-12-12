/**
 * @file src/plugins/forms/index.ts
 * @description Forms plugin for SveltyCMS — form definitions, an admin
 * workspace and a copy-paste embed for the first-party ingestion endpoint.
 *
 * Submissions are **not** handled here. The existing route
 * `POST /api/forms/:collection` remains the only public entry point and only
 * accepts posts for collections that explicitly opt in with `formEnabled: true`.
 * This plugin contributes the product layer: the `plugin_forms_definitions`
 * collection, default settings and the config/workspace UI. Everything stays
 * inert while the plugin is disabled.
 *
 * ### Features:
 * - Definitions collection (`plugin_forms_definitions`)
 * - Settings defaults for the success message and notification recipients
 * - Config-grid tile plus slot-driven admin workspace (no plugin route)
 * - Embed contract documented in the workspace for `POST /api/forms/:collection`
 */

import { definePlugin } from "../define-plugin";

/** Kept as a literal so the client entry never imports the definition module. */
const FORMS_DEFINITIONS_COLLECTION = "plugin_forms_definitions";

export const formsPlugin = definePlugin({
  metadata: {
    id: "forms",
    name: "Forms",
    description:
      "Define contact, lead and newsletter forms, store submissions in an opted-in collection and embed a secure first-party form.",
    version: "1.0.0",
    enabled: false,
    category: "content",
    icon: "mdi:form-select",
    // The runtime part below declares the same set; keep the manifest in sync
    // so the marketplace listing matches what the sandbox actually grants.
    capabilities: ["db:read", "db:write"],
  },
  config: {
    public: {
      definitionsCollection: "plugin_forms_definitions",
    },
  },
  parts: [
    {
      type: "capability",
      capabilities: ["db:read", "db:write"],
    },
    {
      type: "schema",
      collections: [
        {
          name: "plugin_forms_definitions",
          label: "Form Definitions",
          slug: "form-definitions",
          icon: "mdi:form-select",
          description:
            "Reusable form definitions: target collection, embed fields, success copy and notification recipients.",
          fields: [
            { name: "name", label: "Name", widget: { Name: "Input" }, required: true },
            { name: "slug", label: "Slug", widget: { Name: "Input" }, required: true },
            {
              name: "targetCollection",
              label: "Target collection",
              widget: { Name: "Input" },
              required: true,
            },
            { name: "fields", label: "Fields", widget: { Name: "JsonEditor" }, required: true },
            { name: "successMessage", label: "Success message", widget: { Name: "Input" } },
            { name: "redirectUrl", label: "Redirect URL", widget: { Name: "Input" } },
            { name: "enabled", label: "Enabled", widget: { Name: "Checkbox" } },
            { name: "recipients", label: "Recipients", widget: { Name: "JsonEditor" } },
          ],
        },
      ],
    },
    {
      type: "settings",
      declaration: {
        label: "Forms",
        description:
          "Defaults used by new form definitions and by automations listening for the form:submit event.",
        fields: [
          {
            type: "string",
            name: "defaultSuccessMessage",
            label: "Default success message",
            default: "Thanks — your message has been received.",
            description: "Shown after a submission when a definition does not override it.",
          },
          {
            type: "text",
            name: "notificationRecipients",
            label: "Notification recipients",
            description:
              "Comma-separated email addresses for form:submit automations. Definitions may override this list.",
          },
        ],
      },
    },
  ],
  hooks: {
    /**
     * A definition is a contract the public embed relies on: a malformed
     * `targetCollection`, duplicate/reserved field names or a `javascript:`
     * redirect would either post nowhere or render an unusable form. Reject it
     * at write time so `validateFormsDefinition` is an enforced boundary rather
     * than a helper only the tests call.
     */
    beforeSave: async (_context, collection, data) => {
      if (!import.meta.env.SSR || collection !== FORMS_DEFINITIONS_COLLECTION) return data;
      // Dynamic imports keep the validator and the error primitive out of the
      // client-reachable graph of this plugin's `index.ts`.
      const [{ validateFormsDefinition }, { raise }] = await Promise.all([
        import("./forms-definition"),
        import("@utils/error-handling"),
      ]);
      const issues = validateFormsDefinition(data);
      if (issues.length > 0) {
        raise(
          400,
          `Invalid form definition — ${issues.map((issue) => `${issue.field}: ${issue.message}`).join("; ")}`,
          "INVALID_FORM_DEFINITION",
        );
      }
      return data;
    },
  },
  ui: {
    slots: [
      {
        id: "forms-config-tile",
        zone: "config_grid",
        position: 18,
        component: () => import("./ui/config-tile.svelte").then((m) => m.default),
        permissions: ["admin"],
        props: { pluginId: "forms" },
        condition: (ctx: { pluginStates?: Record<string, boolean> }) =>
          ctx?.pluginStates?.["forms"] ?? true,
      },
      {
        id: "forms-workspace",
        zone: "plugin_workspace",
        position: 0,
        component: () => import("./ui/workspace.svelte").then((m) => m.default),
        permissions: ["admin"],
        condition: (ctx: { activePluginId?: string }) => ctx?.activePluginId === "forms",
      },
    ],
  },
});
