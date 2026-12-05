/**
 * @file src/routes/(app)/config/system-settings/settings.remote.ts
 * @description Settings remote functions — LocalCMS, no HTTP hop.
 *
 * ### Features:
 * - same privilege gate as `/api/settings` (admin for mutations)
 * - group keys stored as one preferences document
 */

import { command, query, getRequestEvent } from "$app/server";
import * as v from "valibot";
import { getRequestLocalCMS, remoteErrorMessage } from "@utils/server/request-cms.server";
import { settingsGroups } from "@src/services/system/settings-groups.server";
import type { SettingGroup } from "@src/services/system/settings-groups.meta";
import { isAdmin } from "@src/databases/auth/constants";
import { AppError } from "@utils/error-handling";

const groupIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const loadSettingsGroupSchema = v.object({
  groupId: groupIdSchema,
  bypassCache: v.optional(v.boolean(), false),
});
const saveSettingsGroupSchema = v.object({
  groupId: groupIdSchema,
  values: v.record(v.string(), v.unknown()),
});

/** Pre-indexed settings groups map for O(1) lookup instead of linear `.find()` per request. */
const SETTINGS_GROUP_MAP = new Map(settingsGroups.map((g) => [g.id, g]));

function requireUser() {
  const event = getRequestEvent();
  if (!event.locals.user) throw new AppError("Unauthorized", 401);
  return event;
}

function hasAdminAccess(locals: App.Locals): boolean {
  return locals.isAdmin === true || isAdmin(locals.user);
}

function requireAdmin() {
  const event = requireUser();
  if (!hasAdminAccess(event.locals)) {
    throw new AppError("Admin access required for settings management", 403, "FORBIDDEN");
  }
  return event;
}

/**
 * Read gate for `loadSettingsGroup`.
 *
 * Admin-only groups (and the `all` / `general` aggregate payload, which has no
 * field catalog to filter on) expose stored credentials, so they require an
 * admin session. Groups that are not `adminOnly` stay readable by any
 * signed-in account — they are the public/general configuration surface.
 */
function requireReadAccess(groupId: string, group: SettingGroup | undefined) {
  const event = requireUser();
  // Unknown groups fall through to the aggregate `all` payload, which contains
  // the private environment (JWT/encryption keys, DB credentials). Treat an
  // unknown/empty id as admin-only instead of letting `""` select the aggregate.
  if (!group || groupId === "all" || groupId === "general" || group.adminOnly === true) {
    requireAdmin();
  }
  return event;
}

/** Placeholder substituted for a stored secret instead of its value. */
const MASKED_SECRET = "••••••••";

/**
 * Defence-in-depth for the read path: fields flagged `sensitive` in the group
 * catalog — plus any key that names a credential — never leave the server
 * verbatim for a non-admin reader, even if a group loses its `adminOnly` flag.
 */
const SENSITIVE_KEY_RE =
  /(secret|pass(word|wd)?|token|api[_-]?key|private[_-]?key|credential|refresh|jwt|encryption)/i;

function maskSensitiveValues(
  values: Record<string, unknown>,
  group: SettingGroup | undefined,
): Record<string, unknown> {
  const flaggedKeys = new Set(
    (group?.fields ?? []).filter((field) => field.sensitive === true).map((field) => field.key),
  );
  for (const key of Object.keys(values)) {
    if (!flaggedKeys.has(key) && !SENSITIVE_KEY_RE.test(key)) continue;
    const value = values[key];
    values[key] = value === undefined || value === null || value === "" ? "" : MASKED_SECRET;
  }
  return values;
}

export const loadSettingsGroup = query(
  loadSettingsGroupSchema,
  async ({
    groupId,
    bypassCache = false,
  }): Promise<{
    success: boolean;
    values?: Record<string, unknown>;
    error?: string;
  }> => {
    // Gate before the try: auth failures must surface as 401/403, not as a
    // soft `{ success: false }` that the client could mistake for a data error.
    const group = SETTINGS_GROUP_MAP.get(groupId);
    const event = requireReadAccess(groupId, group);
    const viewerIsAdmin = hasAdminAccess(event.locals);

    try {
      const { cms, tenantId } = await getRequestLocalCMS();
      if (!group && groupId && groupId !== "all" && groupId !== "general") {
        return { success: false, error: `Settings group ${groupId} not found` };
      }

      if (bypassCache) {
        await cms.system.settings.invalidateCache({ tenantId: tenantId as never });
      }

      const values: Record<string, unknown> = {};

      if (group) {
        const keys = group.fields.map((f) => f.key);
        const prefOpts = { scope: "system" as const, tenantId: tenantId as never };
        // Fetch field keys and fallback group document concurrently (eliminates 2-hop DB waterfall).
        const [prefResult, groupDoc] = await Promise.all([
          keys.length > 0
            ? cms.db.system.preferences.getMany(keys, prefOpts).catch(() => null)
            : Promise.resolve(null),
          cms.db.system.preferences.get(groupId, prefOpts).catch(() => null),
        ]);

        if (prefResult?.success && prefResult.data) {
          Object.assign(values, prefResult.data);
        }
        if (groupDoc?.success && groupDoc.data && typeof groupDoc.data === "object") {
          Object.assign(values, groupDoc.data);
        }
      } else {
        const settings = await cms.system.settings.get(groupId || "all", {
          tenantId: tenantId as never,
        });
        if (settings && typeof settings === "object") {
          Object.assign(values, settings);
        }
      }

      return {
        success: true,
        values: viewerIsAdmin ? values : maskSensitiveValues(values, group),
      };
    } catch (err) {
      return { success: false, error: remoteErrorMessage(err, "Failed to load settings") };
    }
  },
);

export const saveSettingsGroup = command(
  saveSettingsGroupSchema,
  async ({
    groupId,
    values,
  }): Promise<{
    success: boolean;
    values?: Record<string, unknown>;
    message?: string;
    error?: string;
    inlang?: {
      added: string[];
      translated: boolean;
      compiled: boolean;
      error?: string;
    };
  }> => {
    // Gate before the try, exactly like the read path above: a 403 must surface
    // as an HTTP error, not as `{ success: false }` inside a 200 response that
    // the client would read as a data error.
    requireAdmin();
    try {
      const { cms, tenantId } = await getRequestLocalCMS();
      const group = SETTINGS_GROUP_MAP.get(groupId);
      if (group) {
        const fieldByKey = new Map(group.fields.map((f) => [f.key, f]));
        const entries = Object.entries(values);
        const ops: Array<{ key: string; value: unknown; category: string; scope: "system" }> = [];
        for (let i = 0; i < entries.length; i++) {
          const [key, val] = entries[i];
          const field = fieldByKey.get(key);
          if (!field) {
            return { success: false, error: `Invalid setting key ${key} for group ${groupId}` };
          }
          ops.push({
            key,
            value: val,
            category: field.category || "private",
            scope: "system",
          });
        }

        if (ops.length > 0) {
          const res = await cms.db.system.preferences.setMany(ops, {
            tenantId: tenantId as never,
          });
          if (!res.success) {
            return { success: false, error: res.error?.message || "Failed to persist settings" };
          }
        }
      } else {
        await cms.system.settings.set(groupId || "all", values, {
          tenantId: tenantId as never,
        });
      }

      // Run cache invalidation, locale sync, and field-permission cache reset concurrently.
      let inlang:
        | {
            added: string[];
            translated: boolean;
            compiled: boolean;
            error?: string;
          }
        | undefined;

      await Promise.all([
        cms.system.settings.invalidateCache({ tenantId: tenantId as never }),
        Array.isArray(values.LOCALES)
          ? import("@src/services/setup/sync-inlang-locales.server")
              .then(({ syncInlangSystemLocales }) =>
                syncInlangSystemLocales(values.LOCALES as string[]),
              )
              .then((res) => {
                inlang = res;
              })
              .catch(() => {
                /* best effort — settings already persisted */
              })
          : Promise.resolve(),
        import("@src/services/security/field-permission-service")
          .then(({ invalidateFieldPermissionCache }) => invalidateFieldPermissionCache())
          .catch(() => {
            /* best effort */
          }),
      ]);

      return {
        success: true,
        message: inlang?.error
          ? "Saved. Machine translation did not finish — run bun translate then bun run paraglide."
          : "Saved",
        values,
        inlang,
      };
    } catch (err) {
      return { success: false, error: remoteErrorMessage(err, "Failed to save settings") };
    }
  },
);

export const resetSettingsGroup = command(
  groupIdSchema,
  async (groupId): Promise<{ success: boolean; message?: string; error?: string }> => {
    try {
      requireAdmin();
      const { cms, tenantId } = await getRequestLocalCMS();
      await cms.system.settings.set(groupId, {}, { tenantId: tenantId as never });
      return { success: true, message: "Reset to defaults" };
    } catch (err) {
      return { success: false, error: remoteErrorMessage(err, "Failed to reset settings") };
    }
  },
);
