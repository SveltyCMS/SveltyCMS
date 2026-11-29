/**
 * @file src/routes/(site)/cart/+page.server.ts
 * @description Guest cart read for the first paint. Same cookie, tenant, and
 * merge-on-login contract as `GET /api/commerce/cart`; mutations still go
 * through the API and refresh this load.
 *
 * ### Features:
 * - guest cart session cookie (read or created)
 * - customer cart merge on login
 * - fail-soft messages that preserve the page's inline error state
 */

import { getDb } from "@src/databases/db";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { LocalCMS } from "@src/services/sdk";
import { pluginRegistry } from "@src/plugins/registry";
import { requireCommerceTenantId } from "@src/plugins/commerce/tenant";
import { createCommerceStore } from "@src/plugins/commerce/store";
import { ensureCartSessionId } from "@src/plugins/commerce/cart-session";
import {
  getOrCreateCart,
  mergeCartOnLogin,
  type CartView,
} from "@src/plugins/commerce/cart-service";
import { getErrorMessage } from "@utils/error-handling";
import { ensureCsrfToken } from "@utils/security/csrf-utils";
import { logger } from "@utils/logger";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, cookies, url }) => {
  try {
    const tenantId = requireCommerceTenantId(locals.tenantId as string | null);
    const adapter = locals.dbAdapter || getDb();
    if (!adapter) return { cart: null, error: "Cart unavailable" };

    const store = createCommerceStore(new LocalCMS(adapter), tenantId);
    const [pluginState, hasCarts, hasProducts] = await Promise.all([
      pluginRegistry.getPluginState("commerce", String(tenantId)),
      store.hasCollection("carts"),
      store.hasCollection("products"),
    ]);
    const enabled = pluginState
      ? pluginState.enabled
      : pluginRegistry.get("commerce")?.metadata?.enabled;
    if (!enabled) return { cart: null, error: "Commerce plugin is not enabled." };
    if (!hasCarts || !hasProducts) {
      return { cart: null, error: "Ecommerce preset collections are missing." };
    }

    const settings = pluginState?.settings as Record<string, unknown> | undefined;
    const rawCurrency = settings?.currency;
    const currency =
      typeof rawCurrency === "string" && rawCurrency.trim()
        ? rawCurrency.trim().toUpperCase()
        : "EUR";
    // The removed client GET used to establish the double-submit cookie on mount.
    ensureCsrfToken(cookies, isSecureCookieContext(url.protocol, url.hostname));
    const sessionId = ensureCartSessionId(cookies, url);
    const user = locals.user as { _id?: string; isAnonymous?: boolean } | null;
    const customerId = user && !user.isAnonymous && user._id ? String(user._id) : null;
    const cart: CartView = customerId
      ? await mergeCartOnLogin(store, { sessionId, customerId, currency })
      : await getOrCreateCart(store, { sessionId, customerId, currency });
    return { cart, error: "" };
  } catch (err) {
    logger.debug("[Commerce] Cart page load failed", { message: getErrorMessage(err) });
    return { cart: null, error: getErrorMessage(err) || "Cart unavailable" };
  }
};
