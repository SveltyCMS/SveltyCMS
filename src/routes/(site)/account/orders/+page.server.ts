/**
 * @file src/routes/(site)/account/orders/+page.server.ts
 * @description Signed-in order history read for the first paint. Admin sees the
 * tenant's orders; a customer sees the rows owned by the layout's `customerId`
 * (the same filter as `GET /api/commerce/orders`).
 */

import { getDb } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { pluginRegistry } from "@src/plugins/registry";
import { requireCommerceTenantId } from "@src/plugins/commerce/tenant";
import { createCommerceStore } from "@src/plugins/commerce/store";
import { getErrorMessage } from "@utils/error-handling";
import { logger } from "@utils/logger";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, parent }) => {
  const { customerId } = await parent();
  try {
    const tenantId = requireCommerceTenantId(locals.tenantId as string | null);
    const adapter = locals.dbAdapter || getDb();
    if (!adapter) return { orders: [], error: "Could not load orders" };

    const store = createCommerceStore(new LocalCMS(adapter), tenantId);
    const [pluginState, hasCarts, hasProducts] = await Promise.all([
      pluginRegistry.getPluginState("commerce", String(tenantId)),
      store.hasCollection("carts"),
      store.hasCollection("products"),
    ]);
    const enabled = pluginState
      ? pluginState.enabled
      : pluginRegistry.get("commerce")?.metadata?.enabled;
    if (!enabled) return { orders: [], error: "Commerce plugin is not enabled." };
    if (!hasCarts || !hasProducts) {
      return { orders: [], error: "Ecommerce preset collections are missing." };
    }

    const isAdmin = locals.isAdmin === true;
    if (!isAdmin && !customerId) {
      return { orders: [], error: "Authentication required to read orders." };
    }
    const rows = await store.findMany("orders", isAdmin ? {} : { customer: customerId }, {
      limit: 50,
    });
    return {
      orders: rows.map((row) => ({
        _id: String(row._id ?? ""),
        orderNumber: String(row.orderNumber ?? ""),
        status: String(row.status ?? ""),
        total: Number(row.total ?? 0),
        createdAt: String(row.createdAt ?? ""),
      })),
      error: "",
    };
  } catch (err) {
    logger.debug("[Commerce] Order history load failed", { message: getErrorMessage(err) });
    return { orders: [], error: getErrorMessage(err) || "Could not load orders" };
  }
};
