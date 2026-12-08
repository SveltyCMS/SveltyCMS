/**
 * @file tests/unit/api/commerce-checkout-security.test.ts
 * @description Ownership and idempotency-scoping tests for public commerce checkout/pay/confirm routes.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: new Map<string, any[]>(),
  sessionCounter: 0,
  activeSessionId: "sess-a",
}));

vi.mock("@src/plugins/registry", () => {
  const settings = {
    legalName: "Svelty Shop",
    legalAddress: "Test St 1",
    legalEmail: "shop@example.com",
    phone: "+49 30 123456",
    vatId: "DE123456789",
    homeCountry: "DE",
    currency: "EUR",
    pricesIncludeTax: true,
  };
  return {
    pluginRegistry: {
      getSettings: () => settings,
      getPluginState: () => ({ enabled: true, settings }),
    },
  };
});

vi.mock("@src/plugins/commerce/tenant", () => ({
  requireCommerceTenantId: () => "default",
}));

vi.mock("@src/plugins/commerce/cart-session", () => ({
  ensureCartSessionId: () => state.activeSessionId,
}));

vi.mock("@src/plugins/commerce/pro", () => ({
  isCommercePro: async () => false,
  requireCommercePro: async () => undefined,
  checkoutPanes: () => [],
}));

vi.mock("@src/plugins/commerce/mail", () => ({
  formatOrderItems: () => [],
  sendLowStock: async () => undefined,
  sendOrderReceived: async () => undefined,
  sendOrderRefunded: async () => undefined,
  sendOrderShipped: async () => undefined,
  sendWithdrawalReceived: async () => undefined,
}));

vi.mock("@src/plugins/stripe/server/payment-gateway", () => ({
  stripePaymentGateway: {
    retrieveIntent: vi.fn(async (id: string) => ({
      id,
      clientSecret: "pi_secret_123",
      amount: 1000,
      currency: "EUR",
      status: "succeeded",
    })),
    createIntent: vi.fn(async () => ({
      id: "pi_new_123",
      clientSecret: "pi_secret_new",
      amount: 1000,
      currency: "EUR",
    })),
  },
}));

vi.mock("@src/plugins/commerce/store", () => ({
  createCommerceStore: () => ({
    tenantId: "default",
    hasCollection: async () => true,
    findOne: async (collection: string, filter: Record<string, unknown>) => {
      const list = state.rows.get(collection) || [];
      return (
        list.find((row) =>
          Object.entries(filter).every(([k, v]) => String(row[k]) === String(v)),
        ) ?? null
      );
    },
    findMany: async (collection: string, filter: Record<string, unknown>) => {
      const list = state.rows.get(collection) || [];
      return list.filter((row) =>
        Object.entries(filter).every(([k, v]) => String(row[k]) === String(v)),
      );
    },
    create: async (collection: string, data: Record<string, unknown>) => {
      const list = state.rows.get(collection) || [];
      const row = { ...data, _id: `${collection}-${list.length + 1}` };
      list.push(row);
      state.rows.set(collection, list);
      return row;
    },
    update: async (collection: string, id: string, data: Record<string, unknown>) => {
      const list = state.rows.get(collection) || [];
      const idx = list.findIndex((r) => r._id === id);
      if (idx >= 0) list[idx] = { ...list[idx], ...data };
    },
    delete: async () => undefined,
  }),
}));

import { handleCommerceRoutes } from "@src/routes/api/[...path]/handlers/commerce";

describe("Commerce checkout/pay/confirm ownership & idempotency scoping", () => {
  beforeEach(() => {
    state.rows.clear();
    state.activeSessionId = "sess-attacker";
    state.rows.set("orders", [
      {
        _id: "order-victim-1",
        orderNumber: "ORD-VICTIM",
        sessionId: "sess-victim",
        customer: "cust-victim",
        customerEmail: "victim@example.com",
        totalCents: 1000,
        currency: "EUR",
        stripePaymentIntentId: "pi_victim",
        idempotencyKey: "sess-victim:shared-idem-key",
        idempotencyResponse: JSON.stringify({
          order: { _id: "order-victim-1", customerEmail: "victim@example.com" },
        }),
      },
    ]);
    state.rows.set("tax_rates", [{ _id: "vat-de", country: "DE", rate: 19 }]);
    state.rows.set("products", [
      { _id: "p1", sku: "SKU1", title: "Item", inventory: 10, inventoryQty: 10 },
    ]);
    state.rows.set("carts", [
      {
        _id: "cart-attacker",
        sessionId: "sess-attacker",
        customer: null,
        items: [{ productId: "p1", title: "Item", sku: "SKU1", qty: 1, unitAmount: 1000 }],
        currency: "EUR",
      },
    ]);
  });

  it("denies POST /api/commerce/pay and /confirm for another session's order", async () => {
    const payEvent = {
      url: new URL("https://shop.example.com/api/commerce/pay"),
      request: new Request("https://shop.example.com/api/commerce/pay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "order-victim-1" }),
      }),
      cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
      locals: { user: null },
    } as never;

    await expect(
      handleCommerceRoutes(payEvent, {} as never, "default" as never, ["commerce", "pay"]),
    ).rejects.toMatchObject({ status: 404, code: "ORDER_NOT_FOUND" });

    const confirmEvent = {
      url: new URL("https://shop.example.com/api/commerce/confirm"),
      request: new Request("https://shop.example.com/api/commerce/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "order-victim-1", intentId: "pi_victim" }),
      }),
      cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
      locals: { user: null },
    } as never;

    await expect(
      handleCommerceRoutes(confirmEvent, {} as never, "default" as never, ["commerce", "confirm"]),
    ).rejects.toMatchObject({ status: 404, code: "ORDER_NOT_FOUND" });
  });

  it("scopes checkout idempotency keys by owner so another session cannot replay victim PII", async () => {
    const checkoutEvent = {
      url: new URL("https://shop.example.com/api/commerce/checkout"),
      request: new Request("https://shop.example.com/api/commerce/checkout", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "shared-idem-key",
        },
        body: JSON.stringify({
          customerName: "Attacker",
          email: "attacker@example.com",
          country: "DE",
          line1: "Street 1",
          postal: "10115",
          city: "Berlin",
          paymentMethod: "bank_transfer",
          termsAccepted: true,
          withdrawalAcknowledged: true,
        }),
      }),
      cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
      locals: { user: null },
    } as never;

    const res = await handleCommerceRoutes(checkoutEvent, {} as never, "default" as never, [
      "commerce",
      "checkout",
    ]);
    const body = (await res.json()) as { data?: { order?: { customerEmail?: string } } };
    expect(res.status).toBe(201);
    expect(body.data?.order?.customerEmail).toBe("attacker@example.com");
  });
});
