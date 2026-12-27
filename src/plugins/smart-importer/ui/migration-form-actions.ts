/**
 * @file src/plugins/smart-importer/ui/migration-form-actions.ts
 * @description SvelteKit form action helpers for the migration wizard plugin page.
 */

/**
 * Completion copy for the wizard. “Migration Complete” is only truthful when
 * nothing failed; otherwise name the failure count and the entry reasons.
 * Media mirroring failures (images that could not be downloaded) count as
 * errors too — the entries import, but their image is missing.
 */
export interface MigrationCompletionSummary {
  heading: "Migration Complete" | "Completed with errors";
  failed: number;
  mediaFailed: number;
  reasons: string[];
}

export function describeImportCompletion(
  result:
    | {
        failed?: unknown;
        failures?: unknown;
        media?: { mirrored?: unknown; failed?: unknown } | null;
      }
    | null
    | undefined,
): MigrationCompletionSummary {
  const failed = typeof result?.failed === "number" && result.failed > 0 ? result.failed : 0;
  const mediaFailed =
    typeof result?.media?.failed === "number" && result.media.failed > 0 ? result.media.failed : 0;
  if (failed === 0 && mediaFailed === 0) {
    return { heading: "Migration Complete", failed: 0, mediaFailed: 0, reasons: [] };
  }

  const reasons: string[] = [];
  if (mediaFailed > 0) {
    reasons.push(
      `${mediaFailed} media file${mediaFailed === 1 ? "" : "s"} could not be downloaded — the affected entries keep the original URL`,
    );
  }

  const rows = Array.isArray(result?.failures) ? result.failures : [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const entry = row as { title?: unknown; externalId?: unknown; reason?: unknown };
    const label =
      typeof entry.title === "string" && entry.title.trim()
        ? entry.title.trim()
        : typeof entry.externalId === "string"
          ? entry.externalId
          : "entry";
    const reason = typeof entry.reason === "string" ? entry.reason : "Import failed";
    reasons.push(`${label}: ${reason}`);
    if (reasons.length >= 10) break;
  }

  return { heading: "Completed with errors", failed, mediaFailed, reasons };
}

/** Wizard field mapping row (detect + TransformationTree) */
export interface MigrationFieldMappingRow {
  source: string;
  target: string;
  confidence: number;
  type: string;
  action: string | undefined;
}

/** Dry-run validation payload shown on wizard step 3 */
export interface MigrationDryRunResult {
  estimatedItems: number | undefined;
  filterReport: { passed: number; excluded: number; reasons: Record<string, number> } | undefined;
  delta: { new: number; changed: number; skipped: number } | undefined;
  schemaDiff:
    | {
        isCompatible: boolean;
        collectionExists: boolean;
        additions: Array<{ fieldName: string; type: string }>;
        modifications: Array<{
          fieldName: string;
          fromType: string;
          toType: string;
          warning: boolean;
        }>;
        deletions: Array<{ fieldName: string }>;
      }
    | undefined;
  previewDiff:
    | {
        summary: { create: number; update: number; skip: number };
        created: Array<{ title: string }>;
        updated: Array<{ title: string; changes: Array<{ field: string }> }>;
      }
    | undefined;
}

const PLUGIN_ID = "smart-importer";
const PLUGIN_API = `/api/plugins/${PLUGIN_ID}`;

/** Unwrap plugin API or SvelteKit form action JSON payloads */
function unwrapFormActionResult<T extends Record<string, unknown>>(
  result: { data?: T; error?: string } & T,
): T {
  if (result.error && !result.success) {
    return result as T;
  }
  return (result.data ?? result) as T;
}

/**
 * Turn any API error envelope into a message a user can act on.
 *
 * The dispatcher returns `{ success: false, message, code }` (not `error`), and
 * action failures can nest the message under `data`, so a plain `error` field
 * check silently degraded to a generic toast.
 */
export function describeApiError(payload: unknown, status: number): string {
  const body = payload as {
    error?: unknown;
    message?: unknown;
    data?: { error?: unknown; message?: unknown };
  } | null;

  const candidates = [body?.error, body?.message, body?.data?.error, body?.data?.message];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
    if (candidate && typeof candidate === "object") {
      const nested = (candidate as { message?: unknown }).message;
      if (typeof nested === "string" && nested.trim()) return nested;
    }
  }

  if (status === 413) {
    return "The file exceeds the server upload limit. Use the CLI import for large exports.";
  }
  return `Request failed (HTTP ${status}).`;
}

export async function postPluginPageAction<T extends Record<string, unknown>>(
  actionName: string,
  formData: FormData,
): Promise<T> {
  formData.set("__action", actionName);
  const response = await fetch(PLUGIN_API, { method: "POST", body: formData });
  const payload = (await response.json().catch(() => null)) as
    | ({ data?: T; error?: unknown } & T)
    | null;

  if (!response.ok) {
    return {
      success: false,
      error: describeApiError(payload, response.status),
    } as unknown as T;
  }

  return unwrapFormActionResult((payload ?? { success: true }) as { data?: T; error?: string } & T);
}

export function postDetectAction(formData: FormData) {
  return postPluginPageAction<{
    success?: boolean;
    format?: string;
    estimatedCount?: number;
    fieldMappings?: Array<{
      source: string;
      target: string;
      confidence: number;
      type: string;
      action?: string;
    }>;
    contentTypes?: string[];
    contentTypeCounts?: Record<string, number>;
    mediaCount?: number;
    skippedCount?: number;
    suggestedTargetCollection?: string;
    /** Suggested collection per source content type (e.g. `{ post: "post", page: "pages" }`). */
    contentTypeTargets?: Record<string, string>;
    license?: { tier?: string };
    licenseBlocked?: boolean;
    error?: string;
  }>("detect", formData);
}

export function postDryRunAction(formData: FormData) {
  return postPluginPageAction<{
    success?: boolean;
    collectionId?: string;
    estimatedItems?: number;
    error?: string;
    [key: string]: unknown;
  }>("dryRun", formData);
}

export function postRollbackAction(formData: FormData) {
  return postPluginPageAction<{
    success?: boolean;
    message?: string;
    error?: string;
  }>("rollback", formData);
}
