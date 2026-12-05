/**
 * @file src/routes/(site)/account/orders/[id]/receipt/+page.server.ts
 * @description Printable receipt read for the first paint. Same ownership and
 * tenant contract as `GET /api/commerce/orders/[id]`; a miss keeps the blank
 * receipt the page rendered before (no error copy exists on this route).
 */

import { getDb } from "@src/databases/db";
import { LocalCMS } from "@src/services/sdk";
import { pluginRegistry } from "@src/plugins/registry";
import { requireCommerceTenantId } from "@src/plugins/commerce/tenant";
import { createCommerceStore } from "@src/plugins/commerce/store";
import { getErrorMessage } from "@utils/error-handling";
import { logger } from "@utils/logger";
import type { PageServerLoad } from "./$types";

interface ReceiptLineView {
  title: string;
  qty: number;
}

interface ReceiptView {
  orderNumber: string;
  status: string;
  customerName: string;
  shippingAddress: string;
  invoiceNumber: string;
  items: ReceiptLineView[];
  netTotal: number;
  taxRate: number;
  taxTotal: number;
  total: number;
  currency: string;
  vatNote: string;
}

export const load: PageServerLoad = async ({ locals, parent, params }) => {
  const { customerId, email, emailVerified } = await parent();
  try {
    const tenantId = requireCommerceTenantId(locals.tenantId as string | null);
    const adapter = locals.dbAdapter || getDb();
    if (!adapter) return { order: null };

    const store = createCommerceStore(new LocalCMS(adapter), tenantId);
    const [pluginState, hasCarts, hasProducts] = await Promise.all([
      pluginRegistry.getPluginState("commerce", String(tenantId)),
      store.hasCollection("carts"),
      store.hasCollection("products"),
    ]);
    const enabled = pluginState
      ? pluginState.enabled
      : pluginRegistry.get("commerce")?.metadata?.enabled;
    if (!enabled || !hasCarts || !hasProducts) return { order: null };

    const isAdmin = locals.isAdmin === true;
    if (!customerId && !isAdmin) return { order: null };

    const row = await store.findOne("orders", { _id: params.id });
    const owns =
      row &&
      (isAdmin ||
        String(row.customer ?? "") === customerId ||
        (emailVerified === true && String(row.customerEmail ?? "") === email));
    if (!row || !owns) return { order: null };

    const order: ReceiptView = {
      orderNumber: String(row.orderNumber ?? ""),
      status: String(row.status ?? ""),
      customerName: String(row.customerName ?? ""),
      shippingAddress: String(row.shippingAddress ?? ""),
      invoiceNumber: String(row.invoiceNumber ?? ""),
      items: Array.isArray(row.items)
        ? (row.items as Array<Record<string, unknown>>).map((line) => ({
            title: String(line.title ?? ""),
            qty: Number(line.qty ?? 0),
          }))
        : [],
      netTotal: Number(row.netTotal ?? 0),
      taxRate: Number(row.taxRate ?? 0),
      taxTotal: Number(row.taxTotal ?? 0),
      total: Number(row.total ?? 0),
      currency: String(row.currency ?? ""),
      vatNote: String(row.vatNote ?? ""),
    };
    return { order };
  } catch (err) {
    logger.debug("[Commerce] Receipt load failed", { message: getErrorMessage(err) });
    return { order: null };
  }
};
