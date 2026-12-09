/**
 * @file src/routes/api/[...path]/handlers/commerce.ts
 * @description Guest-capable commerce API. Not `/api/plugins/*` — guests must
 * not need `plugins:execute`. CSRF is enforced by the dispatcher for mutations.
 *
 * Features:
 * - O(1) Map dispatch for all 15 commerce actions (`COMMERCE_ACTION_MAP`) and
 *   5 order sub-actions (`ORDER_SUB_ACTION_MAP`)
 * - Every collection query is tenant-scoped via CommerceStore
 */

import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import type { LocalCMS } from "@src/services/sdk";
import { AppError, isAppError, raise, rethrow } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { pluginRegistry } from "@src/plugins/registry";
import { requireCommerceTenantId } from "@src/plugins/commerce/tenant";
import { createCommerceStore } from "@src/plugins/commerce/store";
import {
  addCartItem,
  getOrCreateCart,
  mergeCartOnLogin,
  setCartCoupon,
  updateCartItem,
  type CartView,
} from "@src/plugins/commerce/cart-service";
import { ensureCartSessionId } from "@src/plugins/commerce/cart-session";
import { breakdownToMajors, cartIsDigitalOnly, quoteCart } from "@src/plugins/commerce/quotes";
import {
  cancelOrder,
  canCancelOrder,
  OFFLINE_METHODS,
  placeOrder,
  refundOrder,
  transitionOrder,
  type PaymentMethod,
} from "@src/plugins/commerce/order-service";
import { checkoutPanes, isCommercePro, requireCommercePro } from "@src/plugins/commerce/pro";
import {
  formatOrderItems,
  sendLowStock,
  sendOrderReceived,
  sendOrderRefunded,
  sendOrderShipped,
  sendWithdrawalReceived,
} from "@src/plugins/commerce/mail";
import {
  assertTraderIdentity,
  readCommerceLegal,
  traderIdentityReady,
} from "@src/plugins/commerce/legal";
import { declareWithdrawal } from "@src/plugins/commerce/withdrawal";
import { verifyEuVatId } from "@src/plugins/commerce/vies";
import { isEuCountry, viesCountryCode } from "@src/plugins/commerce/vat";
import { nowISODateString } from "@utils/date";
import { deleteAddress, listAddresses, saveAddress } from "@src/plugins/commerce/addresses";
import { paidStatuses, verifyDownloadToken } from "@src/plugins/commerce/downloads.server";
import { resolveDownloadFiles } from "@src/plugins/commerce/download-files.server";
import { expandVariantMatrix } from "@src/plugins/commerce/variants";
import { orderAnalytics } from "@src/plugins/commerce/analytics";
import { ensureCsrfToken } from "@utils/security/csrf-utils";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { normalizeIdempotencyKey, withIdempotency } from "@src/plugins/commerce/idempotency";
import { withKeyLock } from "@src/plugins/commerce/locks";
import { successResponse, createdResponse } from "./base";
import { lazyModule } from "@utils/lazy-module";

const loadStripeGateway = /* @__PURE__ */ lazyModule(
  () => import("@src/plugins/stripe/server/payment-gateway"),
);

const loadStripeWebhooks = /* @__PURE__ */ lazyModule(
  () => import("@src/plugins/stripe/server/webhooks"),
);

type CommerceStore = ReturnType<typeof createCommerceStore>;

interface CommerceUser {
  _id?: string;
  isAnonymous?: boolean;
  isAdmin?: boolean;
  email?: string;
}

interface CommerceContext {
  event: RequestEvent;
  cms: LocalCMS;
  scoped: DatabaseId;
  tenantKey: string;
  store: CommerceStore;
  user: CommerceUser | null;
  customerId: string | null;
  pluginSettings: Record<string, unknown> | undefined;
  currency: string;
  sessionId: string;
  segments: string[];
}

type CommerceActionHandler = (ctx: CommerceContext) => Promise<Response>;

const str = (v: unknown): string => String(v || "").trim();
const optStr = (v: unknown): string | undefined => (v ? String(v) : undefined);
const itemsOf = (order: Record<string, unknown>): CartView["items"] =>
  Array.isArray(order.items) ? (order.items as CartView["items"]) : [];
const cartKey = (ctx: Pick<CommerceContext, "sessionId" | "customerId" | "currency">) => ({
  sessionId: ctx.sessionId,
  customerId: ctx.customerId,
  currency: ctx.currency,
});

async function loadOwnedOrder(
  store: CommerceStore,
  orderId: string,
  owns: (order: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const order = await store.findOne("orders", { _id: orderId });
  if (!order || !owns(order)) raise(404, "Order not found.", "ORDER_NOT_FOUND");
  return order;
}

async function withRouteErrors(
  label: string,
  fallbackMsg: string,
  fn: () => Promise<Response>,
): Promise<Response> {
  try {
    return await fn();
  } catch (err: unknown) {
    rethrow(err);
    if (!isAppError(err)) logger.error(`[${label}] route failed`, err);
    if (isAppError(err)) throw err;
    throw new AppError((err as Error).message || fallbackMsg, 500);
  }
}

async function readJson(event: RequestEvent): Promise<Record<string, unknown>> {
  try {
    const body = await event.request.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch (error) {
    logger.debug("[commerce] malformed or empty json body", error);
    return {};
  }
}

async function handleCommerceCart(ctx: CommerceContext): Promise<Response> {
  const { event, store, customerId } = ctx;
  const key = cartKey(ctx);
  if (event.request.method === "GET") {
    if (customerId) {
      return successResponse(event, await mergeCartOnLogin(store, { ...key, customerId }));
    }
    return successResponse(event, await getOrCreateCart(store, key));
  }
  if (event.request.method === "POST") {
    const [body, allowBundles] = await Promise.all([readJson(event), isCommercePro()]);
    const cart = await addCartItem(store, {
      ...key,
      productId: String(body.productId || ""),
      variantSku: optStr(body.variantSku),
      qty: Number(body.qty ?? 1),
      allowBundles,
    });
    return successResponse(event, cart);
  }
  const body = await readJson(event);
  if (event.request.method === "PATCH" || event.request.method === "DELETE") {
    const cart = await updateCartItem(store, {
      ...key,
      productId: String(body.productId || ""),
      variantSku: optStr(body.variantSku),
      qty: event.request.method === "DELETE" ? 0 : Number(body.qty ?? 0),
    });
    return successResponse(event, cart);
  }
  raise(405, "Method not allowed.", "METHOD_NOT_ALLOWED");
}

async function handleCommerceQuote(ctx: CommerceContext): Promise<Response> {
  const { event, store, pluginSettings } = ctx;
  const [body, cart, allowGiftCards] = await Promise.all([
    readJson(event),
    getOrCreateCart(store, cartKey(ctx)),
    isCommercePro(),
  ]);
  const digitalOnly = cartIsDigitalOnly(cart);
  const legal = readCommerceLegal(pluginSettings);
  const breakdown = await quoteCart(
    store,
    cart,
    {
      country: optStr(body.country),
      state: optStr(body.state),
      giftCardCode: optStr(body.giftCardCode),
    },
    { allowGiftCards, pricesIncludeTax: legal.pricesIncludeTax },
  );
  return successResponse(event, {
    cart,
    totals: breakdownToMajors(breakdown),
    skipShipping: digitalOnly,
  });
}

async function handleCommerceCoupon(ctx: CommerceContext): Promise<Response> {
  const { event, store } = ctx;
  const key = cartKey(ctx);
  const body = await readJson(event);
  const code = body.code == null || body.code === "" ? null : String(body.code);
  if (code) {
    const withCode = await setCartCoupon(store, { ...key, code });
    await quoteCart(store, withCode, {}, { allowGiftCards: false });
    return successResponse(event, withCode);
  }
  return successResponse(event, await setCartCoupon(store, { ...key, code: null }));
}

async function handleCommerceWithdraw({
  event,
  store,
  tenantKey,
  currency,
  pluginSettings,
}: CommerceContext): Promise<Response> {
  if (event.request.method !== "POST") raise(405, "Method not allowed.", "METHOD_NOT_ALLOWED");
  const body = await readJson(event);
  const order = await declareWithdrawal(store, {
    orderNumber: String(body.orderNumber || ""),
    name: String(body.name || ""),
    email: String(body.email || ""),
    confirm: body.confirm === true,
  });
  const legal = readCommerceLegal(pluginSettings);
  await sendWithdrawalReceived(tenantKey, {
    orderNumber: String(order.orderNumber || ""),
    email: String(order.customerEmail || body.email || ""),
    total: `${order.total ?? ""} ${order.currency ?? currency}`,
    status: String(order.status || ""),
    items: formatOrderItems(itemsOf(order)),
    withdrawalAt: String(order.withdrawalAt || ""),
    legalName: legal.legalName,
  });
  return successResponse(event, order);
}

function ownsCheckoutOrder(
  order: Record<string, unknown>,
  { sessionId, customerId, user }: Pick<CommerceContext, "sessionId" | "customerId" | "user">,
): boolean {
  if (user?.isAdmin) return true;
  if (customerId && order.customer && String(order.customer) === customerId) return true;
  if (
    customerId &&
    user?.email &&
    order.customerEmail &&
    String(order.customerEmail).toLowerCase() === String(user.email).toLowerCase()
  ) {
    return true;
  }
  if (sessionId && order.sessionId && String(order.sessionId) === sessionId) return true;
  return false;
}

async function handleCommerceCheckout({
  event,
  scoped,
  store,
  tenantKey,
  user,
  sessionId,
  customerId,
  currency,
  pluginSettings,
}: CommerceContext): Promise<Response> {
  const legal = readCommerceLegal({ ...pluginSettings, currency });
  assertTraderIdentity(legal);
  const [body, cart, allowGiftCards] = await Promise.all([
    readJson(event),
    getOrCreateCart(store, { sessionId, customerId, currency }),
    isCommercePro(),
  ]);
  const digitalOnly = cartIsDigitalOnly(cart);
  const method = String(body.paymentMethod || "stripe") as PaymentMethod;
  if (method !== "stripe" && !(OFFLINE_METHODS as readonly string[]).includes(method)) {
    raise(400, "Unknown payment method.", "PAYMENT_METHOD");
  }
  const customerName = String(body.customerName || "").trim();
  const country = String(body.country || "")
    .trim()
    .toUpperCase();
  const line1 = String(body.line1 || body.shippingAddress || "").trim();
  const postal = String(body.postal || "").trim();
  const city = String(body.city || "").trim();
  if (!customerName) raise(400, "A customer name is required.", "NAME_REQUIRED");
  if (!country) raise(400, "A destination country is required.", "COUNTRY_REQUIRED");
  if (!digitalOnly && (!line1 || !postal || !city)) {
    raise(400, "A shipping address is required.", "ADDRESS_REQUIRED");
  }
  if (body.termsAccepted !== true) {
    raise(400, "Accept the terms and the withdrawal policy to order.", "TERMS_REQUIRED");
  }
  if (body.withdrawalAcknowledged !== true) {
    raise(400, "Acknowledge the withdrawal policy to order.", "WITHDRAWAL_INFO_REQUIRED");
  }
  if (digitalOnly && body.digitalConsent !== true) {
    raise(
      400,
      "Digital goods need express consent to start immediately.",
      "DIGITAL_CONSENT_REQUIRED",
    );
  }

  let vatId = "";
  let vatNote = "";
  let reverseCharge = false;
  if (body.vatId != null && String(body.vatId).trim()) {
    const check = await verifyEuVatId(String(body.vatId));
    if (check.status === "invalid") raise(400, "The VAT ID is not valid.", "VAT_ID_INVALID");
    if (check.status === "valid") {
      vatId = check.id;
      const home = viesCountryCode(legal.homeCountry);
      if (isEuCountry(country) && viesCountryCode(country) !== home) {
        reverseCharge = true;
        vatNote = "Reverse charge. The recipient accounts for the VAT.";
      }
    } else if (check.status === "unavailable") {
      vatId = String(body.vatId)
        .replace(/[\s.-]/g, "")
        .toUpperCase();
      vatNote = "VAT ID could not be verified with VIES. VAT was charged.";
    }
  }

  const breakdown = await quoteCart(
    store,
    cart,
    {
      country,
      state: body.state ? String(body.state) : undefined,
      giftCardCode: body.giftCardCode ? String(body.giftCardCode) : undefined,
    },
    { allowGiftCards, pricesIncludeTax: legal.pricesIncludeTax, reverseCharge },
  );
  const totals = breakdownToMajors(breakdown);
  if (!totals.taxKnown) {
    raise(400, "No VAT rate is configured for this country.", "TAX_RATE_MISSING");
  }
  const shippingBlock = [customerName, line1, `${postal} ${city}`.trim(), country]
    .filter(Boolean)
    .join("\n");
  const billingBlock =
    body.billingSame === false ? String(body.billingAddress || "").trim() : shippingBlock;
  const primaryRate =
    totals.vatLines.find((line) => line.rate > 0)?.rate ?? totals.vatLines[0]?.rate ?? 0;
  const acceptedAt = nowISODateString();
  const bank = (pluginSettings as { bankTransferInstructions?: string } | undefined)
    ?.bankTransferInstructions;
  const rawIdemKey = normalizeIdempotencyKey(event.request.headers.get("idempotency-key"));
  const ownerScope = customerId || sessionId;
  const scopedIdemKey = rawIdemKey ? `${ownerScope}:${rawIdemKey}` : undefined;
  const payload = await withKeyLock(`checkout:${scoped}:${ownerScope}`, () =>
    withIdempotency(
      scopedIdemKey,
      async () => {
        if (!scopedIdemKey) return null;
        const prior = await store.findOne("orders", { idempotencyKey: scopedIdemKey });
        const snap = (prior as Record<string, unknown> | null)?.idempotencyResponse;
        return typeof snap === "string" && snap
          ? (JSON.parse(snap) as Record<string, unknown>)
          : null;
      },
      async () => {
        const order = await placeOrder(store, cart, breakdown, {
          email: String(body.email || user?.email || ""),
          customerName,
          country,
          state: body.state ? String(body.state) : undefined,
          shippingAddress: shippingBlock,
          billingAddress: billingBlock,
          shipLine1: line1,
          shipPostal: postal,
          shipCity: city,
          shipCountry: country,
          notes: body.notes ? String(body.notes) : undefined,
          paymentMethod: method,
          invoiceNumber: `RE-${new Date().getUTCFullYear()}-${Date.now().toString(36).toUpperCase()}`,
          netTotal: totals.net,
          taxRate: primaryRate,
          vatId,
          vatNote,
          termsAcceptedAt: acceptedAt,
          withdrawalInfoProvided: true,
          digitalWaiverAt: digitalOnly ? acceptedAt : "",
        });
        const mailPayload = {
          orderNumber: String(order.orderNumber),
          email: String(order.customerEmail),
          total: `${totals.grandTotal} ${currency}`,
          net: `${totals.net} ${currency}`,
          tax: `${totals.tax} ${currency}`,
          status: String(order.status),
          items: formatOrderItems((order.items as CartView["items"]) || cart.items),
          hostLink: "/account/orders",
          legalName: legal.legalName,
          legalAddress: legal.legalAddress,
          vatId: legal.vatId,
          withdrawalUrl: `${event.url.origin}/widerruf`,
        };
        const built = {
          order,
          totals,
          skipShipping: digitalOnly,
          instructions:
            method === "bank_transfer" ? bank : method === "cod" ? "Pay on delivery." : undefined,
        };
        const lowStockAlerts =
          (order.lowStock as Array<{
            sku: string;
            title: string;
            qty: number;
            threshold: number;
          }>) || [];
        await Promise.all([
          sendOrderReceived(tenantKey, mailPayload),
          ...lowStockAlerts.map((alert) => sendLowStock(tenantKey, alert)),
          ...(scopedIdemKey
            ? [
                store.update("orders", String(order._id ?? ""), {
                  idempotencyKey: scopedIdemKey,
                  idempotencyResponse: JSON.stringify(built),
                }),
              ]
            : []),
        ]);
        return built;
      },
    ),
  );
  return createdResponse(event, payload);
}

async function handleCommercePay({
  event,
  scoped,
  store,
  currency,
  sessionId,
  customerId,
  user,
}: CommerceContext): Promise<Response> {
  const body = await readJson(event);
  if (body.amount != null) {
    logger.warn("[Commerce] Ignoring client-supplied payment amount (F1).");
  }
  const orderId = String(body.orderId || "");
  if (!orderId) {
    raise(400, "orderId is required. Payment amount is taken from the order.", "ORDER_REQUIRED");
  }
  const intentPayload = await withKeyLock(`pay:${scoped}:${orderId}`, async () => {
    const [order, { stripePaymentGateway }] = await Promise.all([
      store.findOne("orders", { _id: orderId }),
      loadStripeGateway(),
    ]);
    if (!order || !ownsCheckoutOrder(order, { sessionId, customerId, user })) {
      raise(404, "Order not found.", "ORDER_NOT_FOUND");
    }
    const amount = Number(order.totalCents);
    if (!Number.isInteger(amount) || amount < 0) {
      raise(400, "Order total is not payable.", "INVALID_TOTAL");
    }
    if (order.stripePaymentIntentId) {
      const existing = await stripePaymentGateway.retrieveIntent(
        String(order.stripePaymentIntentId),
        String(scoped),
      );
      return {
        clientSecret: existing.clientSecret,
        intentId: existing.id,
        amount: existing.amount,
        currency: existing.currency,
      };
    }
    const intent = await stripePaymentGateway.createIntent({
      amount,
      currency: String(order.currency || currency),
      orderId,
      tenantId: String(scoped),
      receiptEmail: String(order.customerEmail || ""),
    });
    await store.update("orders", orderId, { stripePaymentIntentId: intent.id });
    return {
      clientSecret: intent.clientSecret,
      intentId: intent.id,
      amount: intent.amount,
      currency: intent.currency,
    };
  });
  return successResponse(event, intentPayload);
}

async function handleCommerceConfirm({
  event,
  scoped,
  tenantKey,
  store,
  sessionId,
  customerId,
  user,
}: CommerceContext): Promise<Response> {
  const body = await readJson(event);
  const intentId = String(body.intentId || "");
  const orderId = String(body.orderId || "");
  if (!intentId || !orderId) {
    raise(400, "intentId and orderId are required.", "CONFIRM_REQUIRED");
  }
  const updated = await withKeyLock(`confirm:${scoped}:${orderId}`, async () => {
    const [order, { stripePaymentGateway }] = await Promise.all([
      store.findOne("orders", { _id: orderId }),
      loadStripeGateway(),
    ]);
    if (!order || !ownsCheckoutOrder(order, { sessionId, customerId, user })) {
      raise(404, "Order not found.", "ORDER_NOT_FOUND");
    }
    if (order.stripePaymentIntentId && order.stripePaymentIntentId !== intentId) {
      raise(409, "PaymentIntent does not belong to this order.", "INTENT_MISMATCH");
    }
    if (!order.stripePaymentIntentId) {
      raise(409, "No PaymentIntent was created for this order.", "INTENT_MISSING");
    }
    const intent = await stripePaymentGateway.retrieveIntent(intentId, tenantKey);
    if (intent.amount !== Number(order.totalCents)) {
      raise(409, "Paid amount does not match order grandTotal.", "AMOUNT_MISMATCH");
    }
    if (
      order.currency &&
      intent.currency &&
      String(intent.currency).toLowerCase() !== String(order.currency).toLowerCase()
    ) {
      raise(409, "Paid currency does not match order currency.", "CURRENCY_MISMATCH");
    }
    if (intent.status !== "succeeded") {
      raise(409, `Payment not completed (${intent.status}).`, "PAYMENT_INCOMPLETE");
    }
    return transitionOrder(store, orderId, "processing");
  });
  return successResponse(event, updated);
}

interface OrderSubContext {
  ctx: CommerceContext;
  orderId: string;
  isAdmin: boolean;
  owns: (order: Record<string, unknown>) => boolean;
}

type OrderSubActionHandler = {
  mutating?: boolean;
  handle: (subCtx: OrderSubContext) => Promise<Response>;
};

const ORDER_SUB_ACTION_MAP = new Map<string, OrderSubActionHandler>([
  [
    "refund",
    {
      mutating: true,
      handle: async ({ ctx: { event, store }, orderId, isAdmin }) => {
        if (!isAdmin) raise(403, "Only store staff can refund.", "FORBIDDEN");
        const refunded = await refundOrder(store, orderId);
        await sendOrderRefunded({
          orderNumber: String(refunded.orderNumber),
          email: String(refunded.customerEmail),
          total: String(refunded.total ?? ""),
          status: "refunded",
          items: formatOrderItems(itemsOf(refunded)),
        });
        return successResponse(event, refunded);
      },
    },
  ],
  [
    "cancel",
    {
      mutating: true,
      handle: async ({ ctx: { event, store }, orderId, owns }) => {
        await loadOwnedOrder(store, orderId, owns);
        return successResponse(event, await cancelOrder(store, orderId));
      },
    },
  ],
  [
    "reorder",
    {
      mutating: true,
      handle: async ({ ctx, orderId, owns }) => {
        const order = await loadOwnedOrder(ctx.store, orderId, owns);
        const key = cartKey(ctx);
        let cart = await getOrCreateCart(ctx.store, key);
        for (const line of itemsOf(order)) {
          cart = await addCartItem(ctx.store, {
            ...key,
            productId: line.productId,
            variantSku: line.variantSku,
            qty: line.qty,
          });
        }
        return successResponse(ctx.event, cart);
      },
    },
  ],
  [
    "ship",
    {
      mutating: true,
      handle: async ({ ctx: { event, store }, orderId, isAdmin }) => {
        if (!isAdmin) raise(403, "Only store staff can mark shipped.", "FORBIDDEN");
        const body = await readJson(event);
        const shipped = await transitionOrder(store, orderId, "shipped");
        const trackingUrl = str(body.trackingUrl);
        const safeTrackingUrl = /^https?:\/\//i.test(trackingUrl) ? trackingUrl : "";
        await Promise.all([
          ...(safeTrackingUrl
            ? [store.update("orders", orderId, { trackingUrl: safeTrackingUrl })]
            : []),
          sendOrderShipped({
            orderNumber: String(shipped.orderNumber),
            email: String(shipped.customerEmail),
            total: String(shipped.total ?? ""),
            status: "shipped",
            items: formatOrderItems(itemsOf(shipped)),
            trackingUrl: safeTrackingUrl || String(shipped.trackingUrl || ""),
          }),
        ]);
        return successResponse(event, shipped);
      },
    },
  ],
  [
    "downloads",
    {
      handle: async ({ ctx: { event, store, scoped }, orderId, owns }) => {
        const order = await loadOwnedOrder(store, orderId, owns);
        if (!paidStatuses().has(String(order.status))) {
          raise(403, "Downloads are available after payment.", "NOT_PAID");
        }
        const files = await resolveDownloadFiles(store, itemsOf(order), {
          tenantId: String(scoped),
          orderId,
        });
        return successResponse(event, files);
      },
    },
  ],
]);

async function handleCommerceOrders(ctx: CommerceContext): Promise<Response> {
  const { event, store, user, customerId, segments } = ctx;
  const orderId = segments[2];
  const sub = (segments[3] || "").toLowerCase();
  if (!user || user.isAnonymous) {
    raise(401, "Authentication required to read orders.", "UNAUTHORIZED");
  }
  const isAdmin = Boolean(user.isAdmin);
  const owns = (order: Record<string, unknown>) =>
    isAdmin ||
    String(order.customer || "") === String(user._id) ||
    String(order.customerEmail || "") === String(user.email || "");

  if (orderId) {
    const subEntry = sub ? ORDER_SUB_ACTION_MAP.get(sub) : undefined;
    if (subEntry && (!subEntry.mutating || event.request.method !== "GET")) {
      return await subEntry.handle({ ctx, orderId, isAdmin, owns });
    }
    const order = await loadOwnedOrder(store, orderId, owns);
    return successResponse(event, { ...order, canCancel: canCancelOrder(order) });
  }

  if (!isAdmin && !customerId) {
    raise(401, "Authentication required to read orders.", "UNAUTHORIZED");
  }
  const list = await store.findMany("orders", isAdmin ? {} : { customer: customerId }, {
    limit: 50,
  });
  return successResponse(event, list);
}

async function handleCommerceAddresses({
  event,
  store,
  customerId,
  segments,
}: CommerceContext): Promise<Response> {
  if (!customerId) raise(401, "Sign in to manage addresses.", "UNAUTHORIZED");
  const id = segments[2];
  if (event.request.method === "GET") {
    return successResponse(event, await listAddresses(store, customerId));
  }
  if (event.request.method === "DELETE" && id) {
    await deleteAddress(store, customerId, id);
    return successResponse(event, { deleted: true });
  }
  if (event.request.method === "POST") {
    const body = await readJson(event);
    const saved = await saveAddress(store, customerId, body as never);
    return successResponse(event, saved);
  }
  raise(405, "Method not allowed.", "METHOD_NOT_ALLOWED");
}

async function handleCommerceDownload({
  event,
  scoped,
  store,
}: CommerceContext): Promise<Response> {
  const token = event.url.searchParams.get("token") || "";
  const claims = verifyDownloadToken(token);
  if (claims.tenantId !== String(scoped)) {
    raise(403, "Download tenant mismatch.", "TENANT_MISMATCH");
  }
  const [order, product] = await Promise.all([
    store.findOne("orders", { _id: claims.orderId }),
    store.findOne("products", { _id: claims.productId }),
  ]);
  if (!order || !paidStatuses().has(String(order.status))) {
    raise(404, "Download not available.", "NOT_FOUND");
  }
  if (!product?.downloadable) raise(404, "File not found.", "NOT_FOUND");
  return successResponse(event, { file: product.downloadFile, productId: claims.productId });
}

async function handleCommerceVariants({
  event,
  store,
  user,
  segments,
}: CommerceContext): Promise<Response> {
  if (!user || user.isAnonymous) raise(401, "Authentication required.", "UNAUTHORIZED");
  const body = await readJson(event);
  const attributes = Array.isArray(body.attributes) ? body.attributes : [];
  const generated = expandVariantMatrix(attributes as never, {
    skuPrefix: body.skuPrefix ? String(body.skuPrefix) : undefined,
    price: Number(body.price ?? 0),
  });
  const productId = body.productId ? String(body.productId) : "";
  if (productId && event.request.method === "POST" && segments[2] === "apply") {
    if (!user.isAdmin) {
      raise(403, "Only administrators can apply variant matrices directly.", "FORBIDDEN");
    }
    const product = await store.findOne("products", { _id: productId });
    if (!product) raise(404, "Product not found.", "PRODUCT_NOT_FOUND");
    await store.update("products", productId, { variants: generated });
  }
  return successResponse(event, { variants: generated, count: generated.length });
}

const COMMERCE_ACTION_MAP = new Map<string, CommerceActionHandler>([
  ["cart", handleCommerceCart],
  ["quote", handleCommerceQuote],
  ["coupon", handleCommerceCoupon],
  [
    "legal",
    async ({ event, pluginSettings }) => {
      const legal = readCommerceLegal(pluginSettings);
      return successResponse(event, { ...legal, identityReady: traderIdentityReady(legal) });
    },
  ],
  ["withdraw", handleCommerceWithdraw],
  ["checkout", handleCommerceCheckout],
  ["pay", handleCommercePay],
  ["confirm", handleCommerceConfirm],
  [
    "panes",
    async ({ event, pluginSettings }) => {
      const custom = (pluginSettings as { checkoutPanes?: string[] } | undefined)?.checkoutPanes;
      const panes = await checkoutPanes(custom);
      return successResponse(event, { panes });
    },
  ],
  [
    "subscribe",
    async () => {
      await requireCommercePro("Subscriptions");
      raise(
        501,
        "Subscriptions are licensed; Stripe Billing wiring is available via Commerce Pro.",
        "NOT_IMPLEMENTED",
      );
    },
  ],
  ["orders", handleCommerceOrders],
  ["addresses", handleCommerceAddresses],
  ["download", handleCommerceDownload],
  ["variants", handleCommerceVariants],
  [
    "analytics",
    async ({ event, cms, scoped, user }) => {
      if (!user || !user.isAdmin) {
        raise(403, "Store analytics require an admin.", "FORBIDDEN");
      }
      await requireCommercePro("Store analytics");
      return successResponse(event, await orderAnalytics(cms, scoped));
    },
  ],
]);

export async function handleCommerceRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  return withRouteErrors("Commerce", "Commerce operation failed", async () => {
    const scoped = requireCommerceTenantId(tenantId);
    const tenantKey = String(scoped);
    const store = createCommerceStore(cms, scoped);
    const [pluginState, hasCarts, hasProducts] = await Promise.all([
      pluginRegistry.getPluginState("commerce", tenantKey),
      store.hasCollection("carts"),
      store.hasCollection("products"),
    ]);
    const enabled = pluginState
      ? pluginState.enabled
      : pluginRegistry.get("commerce")?.metadata?.enabled;
    if (!enabled) {
      raise(403, "Commerce plugin is not enabled.", "COMMERCE_DISABLED");
    }
    if (!hasCarts || !hasProducts) {
      raise(503, "Ecommerce preset collections are missing.", "COMMERCE_PRESET_MISSING");
    }

    const action = (segments[1] || "").toLowerCase();
    const user = (event.locals.user as CommerceUser | null) ?? null;
    const customerId = user && !user.isAnonymous && user._id ? String(user._id) : null;
    const pluginSettings = pluginState?.settings as Record<string, unknown> | undefined;
    const rawCurrency = pluginSettings?.currency;
    const currency =
      typeof rawCurrency === "string" && rawCurrency.trim()
        ? rawCurrency.trim().toUpperCase()
        : "EUR";
    const sessionId = ensureCartSessionId(event.cookies, event.url);
    const isSecure = isSecureCookieContext(event.url.protocol, event.url.hostname);
    ensureCsrfToken(event.cookies, isSecure);

    const handler = COMMERCE_ACTION_MAP.get(action);
    if (!handler) {
      raise(404, `Unknown commerce action '${action}'.`, "NOT_FOUND");
    }

    return await handler({
      event,
      cms,
      scoped,
      tenantKey,
      store,
      user,
      customerId,
      pluginSettings,
      currency,
      sessionId,
      segments,
    });
  });
}

/**
 * Public Stripe webhook + publishable config.
 */
export async function handleStripeRoutes(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) {
  return withRouteErrors("Stripe", "Stripe operation failed", async () => {
    const action = (segments[1] || "").toLowerCase();
    const scoped = requireCommerceTenantId(tenantId);

    if (action === "config" && event.request.method === "GET") {
      const state = await pluginRegistry.getPluginState("stripe", String(scoped));
      const publishableKey =
        (state?.settings as { publishableKey?: string } | undefined)?.publishableKey || "";
      return successResponse(event, { publishableKey });
    }

    if (action === "webhook" && event.request.method === "POST") {
      const signature = event.request.headers.get("stripe-signature") || "";
      const [payload, { handleStripeWebhook }] = await Promise.all([
        event.request.text(),
        loadStripeWebhooks(),
      ]);
      const adapter = cms.db;
      const result = await handleStripeWebhook(payload, signature, String(scoped), adapter);
      if (!result.received) {
        raise(400, result.error || "Webhook rejected.", "WEBHOOK_REJECTED");
      }
      return successResponse(event, { received: true });
    }

    raise(404, `Unknown stripe action '${action}'.`, "NOT_FOUND");
  });
}
