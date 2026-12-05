/**
 * @file src/routes/(app)/plugin/[...path]/+page.server.ts
 * @description Server load for plugin-contributed admin pages.
 *
 * Resolves the page by path from the plugin page registry, enforces
 * `requiredCapabilities` (403 fail-closed), and runs the page's optional
 * `load` hook (server-only — never exposes secrets to the client).
 */

import { error } from "@sveltejs/kit";
import { isAdmin } from "@src/databases/auth/constants";
import { pluginPageRegistry } from "@src/plugins/plugin-page-registry.svelte.ts";
import { getAuthenticatedUser } from "@utils/page-guards.server";
import { resolveCallerRoles } from "@src/databases/auth/permissions";
import { logger } from "@utils/logger";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const user = getAuthenticatedUser(locals);

  const page = pluginPageRegistry.getByPath(params.path ?? "");
  if (!page) {
    logger.warn(`[PluginPage] No plugin page registered for path: ${params.path}`);
    throw error(404, "Plugin page not found");
  }

  // RBAC gate — admins bypass via fast-path; otherwise roles must carry every
  // required capability. Mirrors the dashboard permission pattern.
  const isAdminUser = locals.isAdmin === true || isAdmin(user);
  // Only the caller's own roles count; locals.roles is the tenant-wide catalog.
  const callerPermissions = new Set(
    resolveCallerRoles(locals).flatMap((role) => role.permissions ?? []),
  );

  const hasCapabilities =
    page.requiredCapabilities.length === 0 ||
    isAdminUser ||
    page.requiredCapabilities.every((capability) => callerPermissions.has(capability));

  if (!hasCapabilities) {
    logger.warn(
      `[PluginPage] User ${user._id} denied access to plugin page "${page.id}" (${page.path})`,
    );
    throw error(403, "Insufficient permissions to view this plugin page");
  }

  let props: Record<string, unknown> = {};
  if (page.load) {
    props = await page.load({
      tenantId: (locals.tenantId as string) || "default",
      user,
      params,
      url,
    });
  }

  return {
    pageId: page.id,
    title: page.title ?? page.nav?.label ?? "Plugin",
    props,
  };
};
