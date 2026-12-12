/**
 * @file src/plugins/forms/forms-definition.ts
 * @description Pure validation and embed helpers for the Forms plugin.
 *
 * The plugin stores form definitions in `plugin_forms_definitions`. This module
 * keeps the shape checks and the HTML embed contract free of framework and
 * database imports so the admin UI, server code and unit tests share one source
 * of truth.
 *
 * ### Features:
 * - Definition validation: name, kebab-case slug, target collection shape, non-empty fields
 * - Optional collection-existence callback for tenant-aware checks
 * - Reserved submission key rejection (privileged/system fields)
 * - Field parsing from JSON text or arrays
 * - Dependency-free, accessible embed snippet for `POST /api/forms/:collection`
 */

/** Collection that stores form definitions created in the admin workspace. */
export const FORMS_DEFINITIONS_COLLECTION = "plugin_forms_definitions";

/** Slug shape used by the definitions collection and embed anchors. */
export const KEBAB_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const COLLECTION_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;
const FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Submission keys the ingestion handler owns and never accepts from a form. */
const RESERVED_FIELD_NAMES = new Set([
  "_id",
  "_formStatus",
  "_formSubmittedAt",
  "_formIpHash",
  "_formUserAgent",
  "_gotcha",
  "_honey",
  "_hp",
  "createdAt",
  "emailVerified",
  "honeypot",
  "isAdmin",
  "isDeleted",
  "isRegistered",
  "mfaRequired",
  "password",
  "passwordHash",
  "permissions",
  "role",
  "status",
  "tenantId",
  "updatedAt",
]);

export type FormsFieldType =
  | "text"
  | "email"
  | "textarea"
  | "number"
  | "checkbox"
  | "select"
  | "tel"
  | "url";

const FORMS_FIELD_TYPES: ReadonlySet<string> = new Set<FormsFieldType>([
  "text",
  "email",
  "textarea",
  "number",
  "checkbox",
  "select",
  "tel",
  "url",
]);

/** One field a form author wants to expose in the embed. */
export interface FormsFieldDefinition {
  name: string;
  label?: string;
  type?: FormsFieldType;
  required?: boolean;
}

/** A form definition as accepted by the validator and consumed by the workspace. */
export interface FormsDefinition {
  name: string;
  slug: string;
  targetCollection: string;
  fields: FormsFieldDefinition[];
  successMessage?: string;
  redirectUrl?: string;
  enabled?: boolean;
  recipients?: string[];
}

/** One validation problem, addressed by a field path such as `fields[0].name`. */
export interface FormsValidationIssue {
  field: string;
  message: string;
}

export interface FormsValidationOptions {
  /** Return true when the target collection exists in the active tenant. */
  collectionExists?: (collectionName: string) => boolean;
}

export interface FormsEmbedOptions {
  submitLabel?: string;
  /**
   * When the CAPTCHA plugin is enabled, the embed must render the provider
   * widget — otherwise every submission carries no token and the server gate
   * (correctly) rejects it. Only the public site key is used here.
   */
  captcha?: { provider: "turnstile" | "hcaptcha"; siteKey: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFormsFieldType(value: string): value is FormsFieldType {
  return FORMS_FIELD_TYPES.has(value);
}

function isSafeRedirect(value: string): boolean {
  if (value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) {
    return true;
  }
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    // catch-allow: a non-URL string is an invalid redirect by definition.
    return false;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderField(field: FormsFieldDefinition): string {
  const name = escapeHtml(field.name);
  const label = escapeHtml(field.label || field.name);
  const required = field.required ? " required" : "";

  if (field.type === "textarea") {
    return `  <label>${label}<textarea name="${name}"${required}></textarea></label>`;
  }

  const type =
    field.type === "email" ||
    field.type === "number" ||
    field.type === "tel" ||
    field.type === "url" ||
    field.type === "checkbox"
      ? field.type
      : "text";

  return `  <label>${label}<input name="${name}" type="${type}"${required} /></label>`;
}

/**
 * Validate a definition record. Returns an empty array when the definition is
 * safe to persist and embed.
 */
export function validateFormsDefinition(
  value: unknown,
  options: FormsValidationOptions = {},
): FormsValidationIssue[] {
  const issues: FormsValidationIssue[] = [];

  if (!isRecord(value)) {
    return [{ field: "definition", message: "Definition must be an object." }];
  }

  const name = value.name;
  if (typeof name !== "string" || name.trim().length === 0) {
    issues.push({ field: "name", message: "Name is required." });
  } else if (name.trim().length > 120) {
    issues.push({ field: "name", message: "Name must be 120 characters or fewer." });
  }

  const slug = value.slug;
  if (typeof slug !== "string" || slug.trim().length === 0) {
    issues.push({ field: "slug", message: "Slug is required." });
  } else {
    const normalized = slug.trim();
    if (normalized.length > 64 || !KEBAB_SLUG_PATTERN.test(normalized)) {
      issues.push({
        field: "slug",
        message:
          "Slug must be kebab-case: lowercase letters, digits and single hyphens (for example 'contact-us').",
      });
    }
  }

  const targetCollection = value.targetCollection;
  if (typeof targetCollection !== "string" || targetCollection.trim().length === 0) {
    issues.push({ field: "targetCollection", message: "Target collection is required." });
  } else {
    const normalized = targetCollection.trim();
    if (!COLLECTION_NAME_PATTERN.test(normalized)) {
      issues.push({
        field: "targetCollection",
        message:
          "Target collection must start with a lowercase letter and contain only lowercase letters, digits, underscores or hyphens.",
      });
    } else if (options.collectionExists && !options.collectionExists(normalized)) {
      issues.push({
        field: "targetCollection",
        message: `Target collection "${normalized}" does not exist.`,
      });
    }
  }

  const fields = value.fields;
  if (!Array.isArray(fields) || fields.length === 0) {
    issues.push({ field: "fields", message: "At least one field is required." });
  } else {
    const seen = new Set<string>();

    fields.forEach((field, index) => {
      const path = `fields[${index}]`;
      if (!isRecord(field)) {
        issues.push({ field: path, message: "Field must be an object." });
        return;
      }

      const fieldName = field.name;
      if (typeof fieldName !== "string" || fieldName.trim().length === 0) {
        issues.push({ field: `${path}.name`, message: "Field name is required." });
        return;
      }

      const normalized = fieldName.trim();
      if (!FIELD_NAME_PATTERN.test(normalized)) {
        issues.push({
          field: `${path}.name`,
          message:
            "Field name must start with a letter and contain only letters, digits or underscores.",
        });
      }
      if (RESERVED_FIELD_NAMES.has(normalized)) {
        issues.push({
          field: `${path}.name`,
          message: `Field name "${normalized}" is reserved by the forms endpoint.`,
        });
      }
      if (seen.has(normalized)) {
        issues.push({
          field: `${path}.name`,
          message: `Duplicate field name "${normalized}".`,
        });
      }
      seen.add(normalized);

      if (field.label !== undefined && typeof field.label !== "string") {
        issues.push({ field: `${path}.label`, message: "Field label must be a string." });
      }
      if (
        field.type !== undefined &&
        (typeof field.type !== "string" || !isFormsFieldType(field.type))
      ) {
        issues.push({
          field: `${path}.type`,
          message: `Field type must be one of: ${[...FORMS_FIELD_TYPES].join(", ")}.`,
        });
      }
      if (field.required !== undefined && typeof field.required !== "boolean") {
        issues.push({ field: `${path}.required`, message: "Field required must be a boolean." });
      }
    });
  }

  if (value.successMessage !== undefined && typeof value.successMessage !== "string") {
    issues.push({ field: "successMessage", message: "Success message must be a string." });
  }

  const redirectUrl = value.redirectUrl;
  if (redirectUrl !== undefined && redirectUrl !== null && redirectUrl !== "") {
    if (typeof redirectUrl !== "string" || !isSafeRedirect(redirectUrl.trim())) {
      issues.push({
        field: "redirectUrl",
        message: "Redirect URL must be a site-relative path or an http(s) URL.",
      });
    }
  }

  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    issues.push({ field: "enabled", message: "Enabled must be a boolean." });
  }

  const recipients = value.recipients;
  if (recipients !== undefined && recipients !== null) {
    if (!Array.isArray(recipients)) {
      issues.push({ field: "recipients", message: "Recipients must be an array of emails." });
    } else {
      recipients.forEach((recipient, index) => {
        if (typeof recipient !== "string" || !EMAIL_PATTERN.test(recipient.trim())) {
          issues.push({
            field: `recipients[${index}]`,
            message: "Recipient must be a valid email address.",
          });
        }
      });
    }
  }

  return issues;
}

/** Type guard built on the same validator, for narrowing untrusted records. */
export function isFormsDefinition(
  value: unknown,
  options: FormsValidationOptions = {},
): value is FormsDefinition {
  return validateFormsDefinition(value, options).length === 0;
}

/**
 * Parse the `fields` column, which may be stored as an array or as a JSON
 * string by the JsonEditor widget.
 */
export function parseFormsFields(raw: unknown): FormsFieldDefinition[] {
  let candidate = raw;

  if (typeof candidate === "string") {
    const text = candidate.trim();
    if (!text) return [];
    try {
      candidate = JSON.parse(text);
    } catch {
      // catch-allow: malformed JSON is treated as an empty field list.
      return [];
    }
  }

  if (!Array.isArray(candidate)) return [];

  const fields: FormsFieldDefinition[] = [];
  for (const entry of candidate) {
    if (!isRecord(entry)) continue;

    const name = entry.name;
    if (typeof name !== "string" || name.trim().length === 0) continue;

    const field: FormsFieldDefinition = { name: name.trim() };
    if (typeof entry.label === "string" && entry.label.trim()) {
      field.label = entry.label.trim();
    }
    if (typeof entry.type === "string" && isFormsFieldType(entry.type)) {
      field.type = entry.type;
    }
    if (typeof entry.required === "boolean") {
      field.required = entry.required;
    }
    fields.push(field);
  }

  return fields;
}

const CAPTCHA_WIDGETS = {
  turnstile: {
    script: "https://challenges.cloudflare.com/turnstile/v0/api.js",
    className: "cf-turnstile",
  },
  hcaptcha: {
    script: "https://js.hcaptcha.com/1/api.js",
    className: "h-captcha",
  },
} as const;

/**
 * Render a CAPTCHA widget for the embed. Returns an empty string when the
 * config is incomplete, so a half-configured plugin never emits a broken widget.
 */
function renderCaptcha(captcha: FormsEmbedOptions["captcha"]): string {
  if (!captcha) return "";
  const siteKey = captcha.siteKey.trim();
  const widget = CAPTCHA_WIDGETS[captcha.provider];
  if (!siteKey || !widget) return "";
  return `  <div class="${widget.className}" data-sitekey="${escapeHtml(siteKey)}"></div>
  <script src="${widget.script}" async defer></script>`;
}

/**
 * Build the copy-paste embed for a definition. The markup posts to the existing
 * first-party ingestion route, includes the invisible honeypot and escapes all
 * author-supplied labels and names. When the CAPTCHA plugin is enabled the
 * caller passes its public config so the provider widget is rendered too.
 */
export function buildFormsEmbedSnippet(
  definition: Pick<FormsDefinition, "targetCollection" | "fields">,
  options: FormsEmbedOptions = {},
): string {
  const action = `/api/forms/${encodeURIComponent(definition.targetCollection)}`;
  const submitLabel = options.submitLabel?.trim() || "Send";
  const inputs = definition.fields.map(renderField).join("\n");
  const captcha = renderCaptcha(options.captcha);

  return `<form action="${escapeHtml(action)}" method="post">
  <!-- Field names must match the target collection's schema-declared fields. -->
${inputs}
  <!-- Honeypot: hidden from humans; bots that fill it are silently dropped. -->
  <div aria-hidden="true" style="position:absolute;inset-inline-start:-9999px">
    <input name="_hp" type="text" tabindex="-1" autocomplete="off" />
  </div>${captcha ? `\n${captcha}` : ""}
  <button type="submit">${escapeHtml(submitLabel)}</button>
</form>`;
}
