/**
 * @file src/routes/(site)/account/addresses/+page.server.ts
 * @description Signed-in customer address book read for the first paint. The
 * account layout has already enforced a non-anonymous session; the read uses
 * the same tenant store and helper as `GET /api/commerce/addresses`.
 */

import { getDb } from "@src/databases/db";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { LocalCMS } from "@src/services/sdk";
import { pluginRegistry } from "@src/plugins/registry";
import { requireCommerceTenantId } from "@src/plugins/commerce/tenant";
import { createCommerceStore } from "@src/plugins/commerce/store";
import { listAddresses } from "@src/plugins/commerce/addresses";
import { getErrorMessage } from "@utils/error-handling";
import { ensureCsrfToken } from "@utils/security/csrf-utils";
import { logger } from "@utils/logger";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, parent, cookies, url }) => {
  const { customerId } = await parent();
  try {
    const tenantId = requireCommerceTenantId(locals.tenantId as string | null);
    const adapter = locals.dbAdapter || getDb();
    if (!adapter) return { addresses: [], error: "Could not load addresses" };

    const store = createCommerceStore(new LocalCMS(adapter), tenantId);
    const [pluginState, hasCarts, hasProducts] = await Promise.all([
      pluginRegistry.getPluginState("commerce", String(tenantId)),
      store.hasCollection("carts"),
      store.hasCollection("products"),
    ]);
    const enabled = pluginState
      ? pluginState.enabled
      : pluginRegistry.get("commerce")?.metadata?.enabled;
    if (!enabled) return { addresses: [], error: "Commerce plugin is not enabled." };
    if (!hasCarts || !hasProducts) {
      return { addresses: [], error: "Ecommerce preset collections are missing." };
    }

    // The removed client GET used to establish the double-submit cookie on mount.
    ensureCsrfToken(cookies, isSecureCookieContext(url.protocol, url.hostname));
    const rows = await listAddresses(store, customerId);
    return {
      addresses: rows.map((row) => ({
        _id: String(row._id ?? ""),
        line1: String(row.line1 ?? ""),
        city: String(row.city ?? ""),
        postal: String(row.postal ?? ""),
        country: String(row.country ?? ""),
      })),
      error: "",
    };
  } catch (err) {
    logger.debug("[Commerce] Address book load failed", { message: getErrorMessage(err) });
    return { addresses: [], error: getErrorMessage(err) || "Could not load addresses" };
  }
};
