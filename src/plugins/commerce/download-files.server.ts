/**
 * @file src/plugins/commerce/download-files.server.ts
 * @description Resolve the downloadable lines of an order with a single product
 * query. Shared by the commerce API handler and the order-detail page loader so
 * page code never imports across route boundaries.
 *
 * ### Features:
 * - one `$in` product lookup + Map (no per-line N+1)
 * - stable response shape, including the legacy `file: null` fallback
 */

import type { CommerceStore } from "@src/plugins/commerce/store";
import type { CartView } from "@src/plugins/commerce/cart-service";
import { signDownloadToken } from "@src/plugins/commerce/downloads.server";

export type DownloadTokenSigner = (input: {
  tenantId: string;
  orderId: string;
  productId: string;
}) => string;

export interface DownloadFileEntry {
  productId: string;
  title: string;
  token: string;
  file: unknown;
}

/**
 * Resolve the downloadable lines of an order with a SINGLE product query.
 *
 * The per-line `findOne` loop was an N+1 on a customer-facing route; one
 * `$in` lookup + Map keeps the response shape identical, including the legacy
 * `file: null` fallback for products that are missing/gone (the token is
 * still issued for those lines).
 */
export async function resolveDownloadFiles(
  store: CommerceStore,
  items: CartView["items"],
  context: { tenantId: string; orderId: string },
  sign: DownloadTokenSigner = signDownloadToken,
): Promise<DownloadFileEntry[]> {
  const lines = items.filter((line) => line.downloadable);
  const productIds = [...new Set(lines.map((line) => String(line.productId)))];
  const products = productIds.length
    ? await store.findMany("products", { _id: { $in: productIds } }, { limit: productIds.length })
    : [];
  const productsById = new Map(products.map((product) => [String(product._id), product]));
  return lines.map((line) => {
    const product = productsById.get(String(line.productId));
    return {
      productId: line.productId,
      title: line.title,
      token: sign({
        tenantId: context.tenantId,
        orderId: context.orderId,
        productId: line.productId,
      }),
      file: product?.downloadFile ?? null,
    };
  });
}
