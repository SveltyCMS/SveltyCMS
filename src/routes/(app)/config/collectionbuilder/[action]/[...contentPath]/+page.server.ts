/**
 * @file src/routes/(app)/config/collectionbuilder/[action]/[...contentPath]/+page.server.ts
 * @description Server-side logic for creating and editing individual collections.
 *
 * #Features:
 * - Handles 'new' and 'edit' actions based on URL parameters.
 * - Checks for authenticated user in locals (set by hooks.server.ts).
 * - Verifies user permissions: Must be admin or have 'config:collectionbuilder' permission.
 * - Fetches all permissions and roles to pass to the client (for UI selectors).
 * - For 'edit' mode, fetches the specific collection data from contentSystem.
 * - For 'new' mode, returns a null collection object.
 * - Serializes collection data, removing functions before sending to the client.
 * - Provides 'saveCollection' and 'deleteCollections' actions for persistence.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Core content engine + types
import { contentSystem } from "@src/content/index.server";
import { syncContentState } from "@src/content/sync-content-state.server";
import type { ContentNode, Schema } from "@src/content/types";
import { isSystemCollection } from "@utils/system-collections";
import {
  DEFAULT_REVISION_LIMIT,
  MAX_REVISION_LIMIT,
  MIN_REVISION_LIMIT,
} from "@src/content/revision-defaults";
// Auth
import { hasCollectionBuilderPermission } from "@src/databases/auth/permissions";
import { validatePhysicalTableName } from "@src/databases/core/collection-name";
import { MigrationEngine, exemptDeclaredFieldRenames } from "@src/services/core/migration-engine";
import { AuditEventType, auditLogService } from "@src/services/security/audit-service";
import { validateRelationTargets } from "../../collectionbuilder-utils";
// Widgets
import { widgetRegistryService } from "@src/services/core/widget-registry-service";
import { type Actions, error, fail, isHttpError, isRedirect } from "@sveltejs/kit";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import {
  SUBMISSION_GUARD_HEADER,
  decideSubmissionGuard,
  warnRecordIdWithoutToken,
} from "@utils/security/submission-guard";
// System Logger
import { logger } from "@utils/logger";
import {
  getCollectionDisplayPath,
  getCollectionFilePath,
  getCollectionsPath,
} from "@utils/tenant.server";
import type { PageServerLoad } from "./$types";
import {
  normalizeCollectionFieldsPayload,
  type OrderedWidgetList,
  validateMinimumCollectionFields,
  widgetConfigKeys,
} from "../../collectionbuilder-utils";

// Type definitions for widget field structure
interface WidgetConfig {
  GuiFields: Record<string, unknown>;
  key: string;
  Name: string;
  widgetId?: string;
}

interface FieldWithWidget {
  widget?: WidgetConfig;
  [key: string]: unknown;
}

interface WidgetGuiSchema {
  imports?: string[];
  [key: string]: unknown;
}

interface WidgetDefinition {
  GuiSchema?: Record<string, WidgetGuiSchema>;
  [key: string]: unknown;
}

type FieldsData = Record<string, FieldWithWidget>;

const WIDGET_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

function isPathInside(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Behavioural schema flags the field canvas does not own. The editor posts them
 * back from the loaded schema (`...collections.active`), so the save action must
 * read them or editing an existing collection silently resets revisions and
 * live preview (CB1: saving a seeded `posts`/`categories` blueprint).
 */
function parseOptionalBoolean(value: FormDataEntryValue | null): boolean | undefined {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function parseOptionalPositiveInt(value: FormDataEntryValue | null): number | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Bound the author-controlled limit to what the Define tab advertises (1–1000). */
function clampRevisionLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_REVISION_LIMIT;
  return Math.min(MAX_REVISION_LIMIT, Math.max(MIN_REVISION_LIMIT, Math.trunc(value)));
}

/** `livePreview` is a boolean or a URL pattern such as `/{slug}?lang={lang}`. */
function parseLivePreview(value: FormDataEntryValue | null): boolean | string | undefined {
  if (value === "true") return true;
  if (value === "false") return false;
  if (typeof value === "string" && value.trim() !== "") return value;
  return undefined;
}

function publicBuilderUser(user: { _id?: { toString(): string } | string }, isAdmin: boolean) {
  const raw = user as {
    _id?: { toString(): string } | string;
    email?: string;
    username?: string;
    role?: string;
    avatar?: unknown;
    locale?: string;
  };
  return {
    id: raw._id?.toString() ?? "",
    email: raw.email,
    username: raw.username,
    role: raw.role,
    avatar: raw.avatar,
    locale: raw.locale,
    isAdmin,
  };
}

// Define load function as async function that takes an event parameter
function deepCloneAndRemoveFunctions(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") return obj;
  if (obj instanceof Date) return new Date(obj.getTime());
  if (Array.isArray(obj)) return obj.map((item) => deepCloneAndRemoveFunctions(item));

  const newObj: Record<string, unknown> = {};
  for (const key in obj as Record<string, unknown>) {
    if (Object.hasOwn(obj, key)) {
      const value = (obj as Record<string, unknown>)[key];
      if (typeof value !== "function") {
        newObj[key] = deepCloneAndRemoveFunctions(value);
      }
    }
  }
  return newObj;
}

function parseNodeCollectionDef(node: ContentNode): Partial<Schema> | null {
  let def: Partial<Schema> | string | undefined = node.collectionDef as
    | Partial<Schema>
    | string
    | undefined;
  if (typeof def === "string") {
    try {
      def = JSON.parse(def) as Partial<Schema>;
    } catch {
      return null;
    }
  }
  return def && typeof def === "object" ? def : null;
}

async function getCollectionByIdentifier(
  identifier: string,
  tenantId: string | null | undefined,
): Promise<Schema | null> {
  const direct = await contentSystem.getCollection(identifier, tenantId);
  if (direct) return direct;
  if (identifier.startsWith("/")) return null;
  return (await contentSystem.getCollection(`/${identifier}`, tenantId)) ?? null;
}

async function resolveCollectionForEdit(
  identifier: string,
  tenantId: string | null | undefined,
): Promise<Schema | null> {
  let currentCollection = await getCollectionByIdentifier(identifier, tenantId);

  if (!currentCollection) {
    logger.warn(`Collection not found at path: ${identifier}. Refreshing content registry...`, {
      identifier,
    });
    await contentSystem.refresh(tenantId);
    currentCollection = await getCollectionByIdentifier(identifier, tenantId);
  }

  if (currentCollection || typeof contentSystem.getContentStructureFromDatabase !== "function") {
    return currentCollection;
  }

  const cleanId = identifier.replace(/^\/+/, "").toLowerCase();
  const strippedId = cleanId.replace(/^collection\//, "");
  const dbNodes = (await contentSystem
    .getContentStructureFromDatabase("flat", tenantId)
    .catch(() => [] as ContentNode[])) as ContentNode[];

  for (const node of dbNodes || []) {
    if (node?.nodeType !== "collection") continue;
    const def = parseNodeCollectionDef(node);
    const candidates = [
      String(node._id ?? ""),
      String(node.name ?? ""),
      String(node.path ?? "").replace(/^\/+/, ""),
      String(node.path ?? "")
        .replace(/^\/+/, "")
        .replace(/^collection\//, ""),
      String(def?._id ?? ""),
      String(def?.slug ?? ""),
    ].map((value) => value.toLowerCase());

    if ((candidates.includes(cleanId) || candidates.includes(strippedId)) && def) {
      return {
        ...def,
        _id: def._id || node._id,
        name: def.name || node.name,
        path: def.path || node.path,
        icon: def.icon || node.icon,
        description: def.description ?? node.description,
      } as Schema;
    }
  }

  return null;
}

export const load: PageServerLoad = async ({ locals, params }) => {
  try {
    const user = getAuthenticatedUser(locals);
    const { roles: tenantRoles, isAdmin } = locals;
    const { action } = params;

    logger.trace(`User authenticated successfully for user: ${user._id}`);

    // 3. Authorization check — admin or config:collectionbuilder (see core-permissions.ts)
    if (!hasCollectionBuilderPermission(user, tenantRoles, isAdmin)) {
      const message = `User ${user._id} lacks config:collectionbuilder permission and is not admin.`;
      logger.warn(message, { userId: user._id, isAdmin });
      throw error(403, "Insufficient permissions");
    }

    const serializedUser = publicBuilderUser(user, Boolean(isAdmin));

    // 5. Handle 'new' action
    if (action === "new") {
      return {
        user: serializedUser,
        roles: tenantRoles || [],
        collection: null,
      };
    }

    // 6. Handle 'edit' action (default)
    await contentSystem.initialize(locals.tenantId);
    const collectionIdentifier = params.contentPath;
    const currentCollection = await resolveCollectionForEdit(collectionIdentifier, locals.tenantId);

    if (!currentCollection) {
      logger.warn(`Collection not found at path: ${collectionIdentifier}`, {
        identifier: collectionIdentifier,
      });
      throw error(404, "Collection not found");
    }

    const serializableCollection = deepCloneAndRemoveFunctions(currentCollection);

    // An adapter may hand back a non-string `_id` (ObjectId). The deep clone
    // drops its prototype, so stringify from the original before it reaches the
    // editor form (which posts this value back as the collection id).
    if (serializableCollection && typeof serializableCollection === "object") {
      const record = serializableCollection as Record<string, unknown>;
      record._id = String((currentCollection as { _id?: unknown })?._id ?? record._id ?? "");
    }

    return {
      user: serializedUser,
      roles: tenantRoles || [],
      collection: serializableCollection,
    };
  } catch (err) {
    // SvelteKit's `error()` / `redirect()` throw plain HttpError/Redirect objects
    // (not Error instances), so the old `err instanceof Error` guard let a real
    // 404 fall through and be re-wrapped as "HTTP 500 — [object Object]".
    if (isRedirect(err) || isHttpError(err)) {
      throw err;
    }
    const message = `Error in load function: ${err instanceof Error ? err.message : String(err)}`;
    logger.error(message);
    throw error(500, message);
  }
};

export const actions: Actions = {
  // Save Collection
  saveCollection: async ({ request, url, locals }) => {
    const user = getAuthenticatedUser(locals);
    const { roles: tenantRoles, isAdmin } = locals;
    try {
      if (!hasCollectionBuilderPermission(user, tenantRoles, isAdmin)) {
        return fail(403, { error: "Insufficient permissions" });
      }

      const formData = await request.formData();
      // Dev-time, once per route: this payload carries `_id` (the collection id)
      // and the request sent no submission token, i.e. exactly the shape that
      // broke saving during CB1. The guard itself must not parse the body to
      // notice it, so the reminder is emitted here, where the payload is already
      // parsed. Never blocks the request.
      if (
        formData.has("_id") &&
        !decideSubmissionGuard(url.searchParams, request.headers.get(SUBMISSION_GUARD_HEADER))
          .engaged
      ) {
        warnRecordIdWithoutToken(url.pathname, locals.tenantId);
      }
      const fieldsData = formData.get("fields") as string;
      const originalName = formData.get("originalName") as string;
      // Server-side validation is authoritative: trim and reject empty/
      // whitespace-only names. The client-side check is bypassable with a
      // direct POST, which previously could write files like `"   .ts"`.
      const contentName = String(formData.get("name") ?? "").trim();
      if (!contentName) {
        return fail(400, { error: "Collection name is required" });
      }
      const tableError = validatePhysicalTableName(contentName);
      if (tableError) {
        return fail(400, { error: tableError });
      }
      // Defense-in-depth beyond path.basename(): reject traversal / separator
      // characters outright instead of silently basenaming them.
      if (/[\\/]|\.\./.test(contentName) || contentName.includes("\u0000")) {
        return fail(400, { error: "Collection name contains invalid characters" });
      }
      const collectionIcon = formData.get("icon") as string;
      const collectionId =
        String(formData.get("_id") ?? "").trim() || contentName.toLowerCase().replace(/\s+/g, "_");
      const collectionSlug = formData.get("slug") as string;
      const collectionDescription = formData.get("description");
      const collectionStatus = formData.get("status") as string;
      const confirmDeletions = formData.get("confirmDeletions") === "true";
      const tenantId = locals.tenantId ?? null;

      // Files own collection existence (C1). A collection whose source file is
      // absent is being created, so the revision default below applies to it.
      const collectionPath = getCollectionFilePath(contentName, tenantId);
      const isNewCollection = !fs.existsSync(collectionPath);

      // Permissions & Settings tab data
      const entriesPerPage = parseInt((formData.get("entriesPerPage") as string) || "20", 10);
      const defaultSortField = (formData.get("defaultSortField") as string) || "createdAt";
      const defaultSortDir = (formData.get("defaultSortDir") as string) || "desc";
      const apiVisible = formData.get("apiVisible") !== "false";
      const formEnabled = formData.get("formEnabled") === "true";
      // Flags carried over from the loaded schema (see the parse helpers above).
      // New collections default to revision history; an existing collection only
      // changes when the builder posts the toggle (explicit `false` is preserved).
      const revisionInput = parseOptionalBoolean(formData.get("revision"));
      const revision = revisionInput ?? (isNewCollection ? true : undefined);
      const revisionLimit =
        revision === true
          ? clampRevisionLimit(parseOptionalPositiveInt(formData.get("revisionLimit")))
          : undefined;
      const livePreview = parseLivePreview(formData.get("livePreview"));

      const federationEnrichmentsRaw = formData.get("federationEnrichments") as string | null;
      let federationEnrichments: Schema["federationEnrichments"];
      if (federationEnrichmentsRaw) {
        try {
          federationEnrichments = JSON.parse(federationEnrichmentsRaw);
        } catch {
          return fail(400, { error: "Invalid federationEnrichments JSON" });
        }
      }

      // Widgets Fields — a field-less or half-formed payload is rejected by the
      // minimum-viable guard below (stubs provision no columns and load as
      // drafts — see docs/reference/architecture/compilation-pipeline.mdx).
      //
      // The list stays an ORDERED ARRAY end to end: the builder's display order
      // is the array order, and re-keying it into an index-keyed map is
      // order-lossy (JSON.stringify emits integer-like keys ascending, so a
      // reordered list is silently rewritten). See normalizeCollectionFieldsPayload.
      let fields: OrderedWidgetList = [];
      if (fieldsData) {
        try {
          const parsed = normalizeCollectionFieldsPayload(JSON.parse(fieldsData));
          if (!parsed) {
            return fail(400, { error: "Invalid fields JSON" });
          }
          fields = parsed;
        } catch {
          return fail(400, { error: "Invalid fields JSON" });
        }
      }

      // Minimum-viable guard: the builder must not persist a stub that cannot
      // survive the pipeline (≥1 field, each with db_fieldName + widget/type).
      const fieldCheck = validateMinimumCollectionFields(fields);
      if (!fieldCheck.ok) {
        return fail(400, { error: fieldCheck.message });
      }

      // Relation-target guard: prevent saving dangling `field.relation` references.
      const existingCollections = await contentSystem.getCollections(tenantId);
      const knownTargets: string[] = [contentName, collectionSlug, collectionId];
      if (Array.isArray(existingCollections)) {
        for (const col of existingCollections) {
          if (col._id) knownTargets.push(String(col._id));
          if (col.name) knownTargets.push(String(col.name));
          if (col.slug) knownTargets.push(String(col.slug));
        }
      }
      const relationCheck = validateRelationTargets(
        fields as unknown as Record<string, unknown>[],
        knownTargets,
      );
      if (!relationCheck.ok) {
        return fail(400, { error: relationCheck.message });
      }

      // 1. Drift Detection & Safety Check
      // Construct a temporary schema for comparison
      const tempSchema: Schema = {
        name: contentName,
        icon: collectionIcon,
        status: collectionStatus as any,
        slug: collectionSlug,
        description: String(collectionDescription || ""),
        fields: fields as any[],
      };

      const migrationPlan = exemptDeclaredFieldRenames(
        await MigrationEngine.createPlan(tempSchema),
        tempSchema.fields,
      );
      if (migrationPlan.requiresMigration && !confirmDeletions) {
        logger.warn(
          `Drift detected for collection ${contentName}. Save blocked pending confirmation.`,
        );
        return {
          driftDetected: true,
          plan: migrationPlan,
        };
      }

      const { imports, widgetTokens } = await goThrough(fields, fieldsData);

      // Generate collection file using AST transformation
      const content = await generateCollectionFileWithAST({
        collectionId,
        contentName,
        collectionIcon,
        collectionStatus,
        collectionDescription,
        collectionSlug,
        fields,
        imports,
        widgetTokens,
        tenantId,
        entriesPerPage,
        defaultSortField,
        defaultSortDir,
        apiVisible,
        formEnabled,
        revision,
        revisionLimit,
        livePreview,
        federationEnrichments,
      });

      // Use tenant-aware path resolution
      const oldCollectionPath = originalName ? getCollectionFilePath(originalName, tenantId) : null;
      const collectionsRoot = getCollectionsPath(tenantId);
      if (!isPathInside(collectionsRoot, collectionPath)) {
        return fail(400, { error: "Invalid collection path" });
      }
      if (oldCollectionPath && !isPathInside(collectionsRoot, oldCollectionPath)) {
        return fail(400, { error: "Invalid collection path" });
      }

      if (originalName && originalName !== contentName && oldCollectionPath) {
        // Guard: reject renaming FROM a system collection
        if (isSystemCollection(originalName)) {
          return fail(400, { error: `Cannot rename system collection: ${originalName}` });
        }

        fs.renameSync(oldCollectionPath, collectionPath);
      }
      // Ensure parent directory exists (Node.js writeFileSync does NOT auto-create parents)
      fs.mkdirSync(path.dirname(collectionPath), { recursive: true });
      fs.writeFileSync(collectionPath, content);

      // Unified coordinator: compile (target file) + refresh + models + GUI lock
      // so the Vite watcher does not double-compile the same write.
      const relativeSource = path.basename(collectionPath);
      const syncResult = await syncContentState({
        reason: "collection-save",
        tenantId,
        targetFile: relativeSource,
        changedFile: collectionPath,
        fullBuild: Boolean(originalName && originalName !== contentName),
      });

      logger.info(
        `[SaveCollection] synced ${contentName} in ${syncResult.metrics.totalMs}ms (processed=${syncResult.metrics.processed})`,
      );
      void auditLogService
        .logEvent({
          action: "collection_schema_saved",
          eventType: AuditEventType.SCHEMA_UPDATED,
          actorId: (locals.user?._id ?? null) as import("@src/content/types").DatabaseId | null,
          actorEmail: locals.user?.email || "unknown",
          actorRole: locals.user?.role,
          targetId: collectionId as import("@src/content/types").DatabaseId,
          targetType: "collection_schema",
          tenantId: (tenantId ?? null) as import("@src/content/types").DatabaseId | null,
          details: {
            collection: contentName,
            isNew: !originalName,
            fieldCount: Array.isArray(fields) ? fields.length : 0,
          },
        })
        .catch((err) => logger.debug("[SaveCollection] schema audit failed", err));
      return {
        contentVersion: syncResult.contentVersion,
        changedIds: syncResult.changedIds,
      };
    } catch (err) {
      if (isRedirect(err) || isHttpError(err)) throw err;
      const message = `Error in saveCollection action: ${err instanceof Error ? err.message : String(err)}`;
      logger.error(message);
      return fail(500, { error: message });
    }
  },

  // Delete collection
  deleteCollections: async ({ request, locals }) => {
    const user = getAuthenticatedUser(locals);
    const { roles: tenantRoles, isAdmin } = locals;
    try {
      if (!hasCollectionBuilderPermission(user, tenantRoles, isAdmin)) {
        return fail(403, { error: "Insufficient permissions" });
      }

      const formData = await request.formData();
      const rawName = String(formData.get("name") ?? formData.get("contentTypes") ?? "").trim();
      if (!rawName || /[\\/]|\.\./.test(rawName) || rawName.includes("\u0000")) {
        return fail(400, { error: "Invalid collection name" });
      }

      const tenantId = locals.tenantId ?? null;

      // Guard: reject deletion of any system collection BEFORE fs.unlinkSync
      if (isSystemCollection(rawName)) {
        return fail(400, { error: `Cannot delete system collection: ${rawName}` });
      }

      const targetFile = getCollectionFilePath(rawName, tenantId);
      const collectionsRoot = getCollectionsPath(tenantId);
      if (!isPathInside(collectionsRoot, targetFile)) {
        return fail(400, { error: "Invalid collection path" });
      }

      if (fs.existsSync(targetFile)) {
        fs.unlinkSync(targetFile);
      }
      await syncContentState({
        reason: "collection-save",
        tenantId,
        fullBuild: true,
        changedFile: targetFile,
      });
      return { success: true };
    } catch (err) {
      if (isRedirect(err) || isHttpError(err)) throw err;
      const message = `Error in deleteCollections action: ${err instanceof Error ? err.message : String(err)}`;
      logger.error(message);
      return fail(500, { error: message });
    }
  },
};

const SAFE_IMPORT_BINDINGS_RE = /^[A-Za-z_$][A-Za-z0-9_$,\s]*$/;

// Recursively goes through a collection's fields
// Accepts the ordered builder list (array) as well as a legacy field map —
// `for..in` walks array indices in order, so the widget order is preserved.
async function goThrough(
  object: OrderedWidgetList | FieldsData,
  fields: string,
): Promise<{ imports: string; widgetTokens: Map<string, string> }> {
  const imports = new Set<string>();
  const widgetTokens = new Map<string, string>();
  const tokenNonce = crypto.randomUUID().replace(/-/g, "");
  let tokenSeq = 0;
  const widgetFunctions = await widgetRegistryService.getAllWidgets();

  // 🚀 Parse fields payload once outside the recursive loop instead of O(N) times per field
  let parsedFieldsMap: Record<string, any> = {};
  try {
    parsedFieldsMap = JSON.parse(fields || "{}");
  } catch {
    parsedFieldsMap = {};
  }

  async function processField(field: Record<string, unknown>): Promise<void> {
    if (!(field instanceof Object)) {
      return;
    }

    for (const key in field) {
      if (!Object.hasOwn(field, key)) {
        continue;
      }
      const fieldValue = field[key];

      // Recursively process nested fields
      if (typeof fieldValue === "object" && fieldValue !== null) {
        await processField(fieldValue as FieldWithWidget);
      }

      // Check if this field has a widget configuration
      if (!fieldValue || typeof fieldValue !== "object") {
        continue;
      }
      const fieldWithWidget = fieldValue as FieldWithWidget;
      if (!fieldWithWidget.widget) {
        continue;
      }

      // Get widget definition — only registered, identifier-safe names
      const widgetName = fieldWithWidget.widget.Name;
      if (
        typeof widgetName !== "string" ||
        !WIDGET_NAME_RE.test(widgetName) ||
        !widgetFunctions.has(widgetName)
      ) {
        continue;
      }
      const widget = widgetFunctions.get(widgetName) as unknown as WidgetDefinition;
      if (!widget?.GuiSchema) {
        continue;
      }

      // Process widget imports with strict identifier validation
      for (const importKey in widget.GuiSchema) {
        if (!Object.hasOwn(widget.GuiSchema, importKey)) {
          continue;
        }
        const widgetImport = widget.GuiSchema[importKey].imports;
        if (!widgetImport) {
          continue;
        }

        for (const IMPORT of widgetImport) {
          if (!IMPORT || typeof IMPORT !== "string") continue;
          const importValue = fieldWithWidget[importKey];
          const replacement = (
            typeof importValue === "string"
              ? importValue
              : importValue != null
                ? String(importValue)
                : ""
          )
            .replace(/🗑️/g, "")
            .trim();
          if (replacement && !SAFE_IMPORT_BINDINGS_RE.test(replacement)) {
            throw new Error(`Invalid widget import identifier for "${importKey}"`);
          }
          imports.add(IMPORT.replace(`{${importKey}}`, replacement));
        }
      }

      // Validate widget function identifier strictly against WIDGET_NAME_RE and registered widgets
      const candidateFnName =
        fieldWithWidget.widget.key ||
        fieldWithWidget.widget.Name ||
        fieldWithWidget.widget.widgetId;
      const widgetFnName =
        typeof candidateFnName === "string" &&
        WIDGET_NAME_RE.test(candidateFnName) &&
        widgetFunctions.has(candidateFnName)
          ? candidateFnName
          : widgetName;

      const widgetConfig: Record<string, unknown> = {};
      for (const guiKey of widgetConfigKeys(Object.keys(widget.GuiSchema || {}))) {
        if (guiKey === "permissions") {
          continue;
        }
        if (fieldWithWidget[guiKey] !== undefined) {
          widgetConfig[guiKey] = fieldWithWidget[guiKey];
        }
      }
      if (parsedFieldsMap[key]?.permissions) {
        widgetConfig.permissions = removeFalseValues(parsedFieldsMap[key].permissions);
      }

      const widgetCallExpr = `widgets.${widgetFnName}(${JSON.stringify(widgetConfig)})`;
      const token = `__SVELTY_WIDGET_TOKEN_${tokenNonce}_${tokenSeq++}__`;
      widgetTokens.set(token, widgetCallExpr);
      field[key] = token as unknown as FieldWithWidget;
    }
  }

  try {
    await processField(object as Record<string, unknown>);
    return { imports: Array.from(imports).join("\n"), widgetTokens };
  } catch (err) {
    const message = `Error in goThrough function: ${err instanceof Error ? err.message : String(err)}`;
    logger.error(message);
    throw error(500, message);
  }
}

// Check if permissions are present and append them

// Remove false values from an object
function removeFalseValues(obj: unknown): unknown {
  if (typeof obj !== "object" || obj === null) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(removeFalseValues).filter(Boolean);
  }

  return Object.fromEntries(
    Object.entries(obj)
      .map(([key, value]) => [key, removeFalseValues(value)])
      .filter(([, value]) => value !== false),
  );
}

// Deterministic, zero-AST collection file generation (< 0.05ms)
interface CollectionData {
  collectionId: string;
  collectionDescription: string | FormDataEntryValue | null;
  collectionIcon: string;
  collectionSlug: string;
  collectionStatus: string;
  contentName: string;
  fields: OrderedWidgetList | FieldsData;
  imports: string;
  widgetTokens?: Map<string, string>;
  tenantId?: string | null | null;
  entriesPerPage?: number;
  defaultSortField?: string;
  defaultSortDir?: string;
  apiVisible?: boolean;
  formEnabled?: boolean;
  revision?: boolean;
  revisionLimit?: number;
  livePreview?: boolean | string;
  federationEnrichments?: Schema["federationEnrichments"];
}

async function generateCollectionFileWithAST(data: CollectionData): Promise<string> {
  const displayPath = getCollectionDisplayPath(data.contentName, data.tenantId);

  // Serialize fields array on a single line so persistedFieldsLiteral regex matches cleanly.
  // Replace only server-minted opaque widget tokens (never globally unescape `\"`).
  let fieldsCode = JSON.stringify(data.fields);
  if (data.widgetTokens && data.widgetTokens.size > 0) {
    for (const [token, expr] of data.widgetTokens) {
      fieldsCode = fieldsCode.replaceAll(JSON.stringify(token), () => expr);
    }
  }

  const optionalProps: string[] = [];
  if (data.entriesPerPage && data.entriesPerPage !== 20) {
    optionalProps.push(`\tentriesPerPage: ${data.entriesPerPage},`);
  }
  if (data.defaultSortField && data.defaultSortField !== "createdAt") {
    optionalProps.push(`\tdefaultSortField: ${JSON.stringify(data.defaultSortField)},`);
  }
  if (data.defaultSortDir && data.defaultSortDir !== "desc") {
    optionalProps.push(`\tdefaultSortDir: ${JSON.stringify(data.defaultSortDir)},`);
  }
  if (data.apiVisible === false) {
    optionalProps.push(`\tapiVisible: false,`);
  }
  if (data.formEnabled === true) {
    optionalProps.push(`\tformEnabled: true,`);
  }
  // Behavioural flags (revisions / live preview) survive an edit of an existing
  // collection — the builder posts them, so the generated file must re-emit them.
  // `revisionLimit` only means something while revisions are on; emitting a limit
  // for a collection that opted out would add a stray flag on every save.
  if (data.revision === true) {
    optionalProps.push(`\trevision: true,`);
    if (typeof data.revisionLimit === "number" && data.revisionLimit > 0) {
      optionalProps.push(`\trevisionLimit: ${data.revisionLimit},`);
    }
  }
  if (data.livePreview === true) {
    optionalProps.push(`\tlivePreview: true,`);
  } else if (typeof data.livePreview === "string" && data.livePreview.length > 0) {
    optionalProps.push(`\tlivePreview: ${JSON.stringify(data.livePreview)},`);
  }
  if (data.federationEnrichments?.length) {
    optionalProps.push(
      `\tfederationEnrichments: ${JSON.stringify(data.federationEnrichments, null, "\t")},`,
    );
  }

  const optionalSection = optionalProps.length > 0 ? `\n${optionalProps.join("\n")}` : "";

  return `/**
 * @file ${displayPath}
 * @description Collection file for ${data.contentName}
 */

${data.imports ? `${data.imports}\n` : ""}import { widgets } from '@widgets/widget-manager.svelte';
import type { Schema } from '@src/content/types';

export const schema: Schema = {
	_id: ${JSON.stringify(data.collectionId)},
	name: ${JSON.stringify(data.contentName)},
	icon: ${JSON.stringify(data.collectionIcon)},
	status: ${JSON.stringify(data.collectionStatus)},
	description: ${JSON.stringify(String(data.collectionDescription || ""))},
	slug: ${JSON.stringify(data.collectionSlug)},
	fields: ${fieldsCode},${optionalSection}
};
`;
}
