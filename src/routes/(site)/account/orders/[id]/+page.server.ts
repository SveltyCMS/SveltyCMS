/**
 * @file src/routes/(site)/account/orders/[id]/+page.server.ts
 * @description Order detail for the first paint, including signed download
 * tokens. Ownership, tenant scope, and the paid-status gate mirror
 * `GET /api/commerce/orders/[id]` and `.../downloads`.
 */

import { getDb } from "@src/databases/db";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { LocalCMS } from "@src/services/sdk";
import { pluginRegistry } from "@src/plugins/registry";
import { requireCommerceTenantId } from "@src/plugins/commerce/tenant";
import { createCommerceStore } from "@src/plugins/commerce/store";
import { canCancelOrder } from "@src/plugins/commerce/order-service";
import { paidStatuses } from "@src/plugins/commerce/downloads.server";
import type { CartView } from "@src/plugins/commerce/cart-service";
import { resolveDownloadFiles } from "@src/plugins/commerce/download-files.server";
import { getErrorMessage } from "@utils/error-handling";
import { ensureCsrfToken } from "@utils/security/csrf-utils";
import { logger } from "@utils/logger";
import type { PageServerLoad } from "./$types";

interface OrderLineView {
  title: string;
  qty: number;
  sku: string;
}

interface OrderView {
  _id: string;
  orderNumber: string;
  status: string;
  total: number;
  currency: string;
  items: OrderLineView[];
  canCancel: boolean;
}

export const load: PageServerLoad = async ({ locals, parent, params, cookies, url }) => {
  const { customerId, email, emailVerified } = await parent();
  try {
    const tenantId = requireCommerceTenantId(locals.tenantId as string | null);
    const adapter = locals.dbAdapter || getDb();
    if (!adapter) return { order: null, downloads: [], error: "Order not found." };

    const store = createCommerceStore(new LocalCMS(adapter), tenantId);
    const [pluginState, hasCarts, hasProducts] = await Promise.all([
      pluginRegistry.getPluginState("commerce", String(tenantId)),
      store.hasCollection("carts"),
      store.hasCollection("products"),
    ]);
    const enabled = pluginState
      ? pluginState.enabled
      : pluginRegistry.get("commerce")?.metadata?.enabled;
    if (!enabled) return { order: null, downloads: [], error: "Commerce plugin is not enabled." };
    if (!hasCarts || !hasProducts) {
      return { order: null, downloads: [], error: "Ecommerce preset collections are missing." };
    }

    const isAdmin = locals.isAdmin === true;
    const owns = (order: Record<string, unknown>) =>
      isAdmin ||
      String(order.customer ?? "") === customerId ||
      (emailVerified === true && String(order.customerEmail ?? "") === email);
    if (!customerId && !isAdmin) {
      return { order: null, downloads: [], error: "Authentication required to read orders." };
    }

    // The removed client GETs used to establish the double-submit cookie on mount.
    ensureCsrfToken(cookies, isSecureCookieContext(url.protocol, url.hostname));
    const row = await store.findOne("orders", { _id: params.id });
    if (!row || !owns(row)) {
      return { order: null, downloads: [], error: "Order not found." };
    }

    const items = Array.isArray(row.items)
      ? (row.items as Array<Record<string, unknown>>).map((line) => ({
          title: String(line.title ?? ""),
          qty: Number(line.qty ?? 0),
          sku: String(line.sku ?? ""),
        }))
      : [];
    const downloads = paidStatuses().has(String(row.status))
      ? (
          await resolveDownloadFiles(
            store,
            Array.isArray(row.items) ? (row.items as CartView["items"]) : [],
            { tenantId: String(tenantId), orderId: String(row._id ?? params.id) },
          )
        ).map((entry) => ({ title: entry.title, token: entry.token }))
      : [];
    const order: OrderView = {
      _id: String(row._id ?? params.id),
      orderNumber: String(row.orderNumber ?? ""),
      status: String(row.status ?? ""),
      total: Number(row.total ?? 0),
      currency: String(row.currency ?? ""),
      items,
      canCancel: canCancelOrder(row),
    };
    return { order, downloads, error: "" };
  } catch (err) {
    logger.debug("[Commerce] Order detail load failed", { message: getErrorMessage(err) });
    return { order: null, downloads: [], error: getErrorMessage(err) || "Order not found." };
  }
};
