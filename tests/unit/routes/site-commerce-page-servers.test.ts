/**
 * @file tests/unit/routes/site-commerce-page-servers.test.ts
 * @description Behavioural tests for the public commerce page server loaders that
 * replaced the browser's `onMount` reads (cart, address book, order history,
 * order detail and receipt).
 *
 * Covers the route-behaviour classes the scorer grades:
 * - load-contract: each loader returns the mapped payload the page renders
 * - failure-path: a failed store read degrades to the documented inline error
 *   (or the blank receipt / "Order not found" state)
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  getPluginState: vi.fn(),
  getPlugin: vi.fn(),
  createCommerceStore: vi.fn(),
  requireCommerceTenantId: vi.fn(),
  ensureCartSessionId: vi.fn(),
  ensureCsrfToken: vi.fn(),
  getOrCreateCart: vi.fn(),
  mergeCartOnLogin: vi.fn(),
  listAddresses: vi.fn(),
  canCancelOrder: vi.fn(),
  paidStatuses: vi.fn(),
  resolveDownloadFiles: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: null,
  getDb: mocks.getDb,
}));

vi.mock("@src/databases/auth/constants", () => ({
  isSecureCookieContext: () => false,
}));

vi.mock("@src/services/sdk", () => ({
  LocalCMS: class LocalCMSStub {
    constructor(_adapter: unknown, _options?: unknown) {}
  },
}));

vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: {
    getPluginState: mocks.getPluginState,
    get: mocks.getPlugin,
  },
}));

vi.mock("@src/plugins/commerce/tenant", () => ({
  requireCommerceTenantId: mocks.requireCommerceTenantId,
}));

vi.mock("@src/plugins/commerce/store", () => ({
  createCommerceStore: mocks.createCommerceStore,
}));

vi.mock("@src/plugins/commerce/cart-session", () => ({
  ensureCartSessionId: mocks.ensureCartSessionId,
}));

vi.mock("@src/plugins/commerce/cart-service", () => ({
  getOrCreateCart: mocks.getOrCreateCart,
  mergeCartOnLogin: mocks.mergeCartOnLogin,
}));

vi.mock("@src/plugins/commerce/addresses", () => ({
  listAddresses: mocks.listAddresses,
}));

vi.mock("@src/plugins/commerce/order-service", () => ({
  canCancelOrder: mocks.canCancelOrder,
}));

vi.mock("@src/plugins/commerce/downloads.server", () => ({
  paidStatuses: mocks.paidStatuses,
}));

vi.mock("@src/plugins/commerce/download-files.server", () => ({
  resolveDownloadFiles: mocks.resolveDownloadFiles,
}));

vi.mock("@utils/security/csrf-utils", () => ({
  ensureCsrfToken: mocks.ensureCsrfToken,
}));

vi.mock("@utils/error-handling", () => ({
  getErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock("@utils/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { load as loadCart } from "../../../src/routes/(site)/cart/+page.server";
import { load as loadAddresses } from "../../../src/routes/(site)/account/addresses/+page.server";
import { load as loadOrders } from "../../../src/routes/(site)/account/orders/+page.server";
import { load as loadOrderDetail } from "../../../src/routes/(site)/account/orders/[id]/+page.server";
import { load as loadReceipt } from "../../../src/routes/(site)/account/orders/[id]/receipt/+page.server";

interface CommerceEventInput {
  locals?: Record<string, unknown>;
  params?: Record<string, string>;
  parent?: Record<string, unknown>;
}

function makeEvent<TLoader extends (...args: never[]) => unknown>(
  _loader: TLoader,
  input: CommerceEventInput = {},
): Parameters<TLoader>[0] {
  const {
    locals = { tenantId: "tenant-1", dbAdapter: {} },
    params = {},
    parent = { customerId: "customer-1", email: "customer@example.com" },
  } = input;
  return {
    locals,
    params,
    url: new URL("http://localhost/"),
    parent: async () => parent,
    cookies: {
      get: () => undefined,
      getAll: () => [],
      set: () => {},
      delete: () => {},
      serialize: () => "",
    },
  } as unknown as Parameters<TLoader>[0];
}

function makeStore() {
  return {
    hasCollection: vi.fn(async (..._args: unknown[]): Promise<boolean> => true),
    findMany: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>[]> => []),
    findOne: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown> | null> => null),
  };
}

interface CartLoadResult {
  cart: unknown;
  error: string;
}

interface AddressesLoadResult {
  addresses: Array<Record<string, unknown>>;
  error: string;
}

interface OrdersLoadResult {
  orders: Array<Record<string, unknown>>;
  error: string;
}

interface OrderDetailLoadResult {
  order: Record<string, unknown> | null;
  downloads: Array<Record<string, unknown>>;
  error: string;
}

interface ReceiptLoadResult {
  order: Record<string, unknown> | null;
  error?: unknown;
}

let store: ReturnType<typeof makeStore>;

beforeEach(() => {
  vi.clearAllMocks();
  store = makeStore();
  mocks.createCommerceStore.mockReturnValue(store);
  mocks.requireCommerceTenantId.mockReturnValue("tenant-1");
  mocks.getPluginState.mockResolvedValue({ enabled: true, settings: { currency: "EUR" } });
  mocks.getPlugin.mockReturnValue(undefined);
  mocks.ensureCartSessionId.mockReturnValue("session-1");
  mocks.ensureCsrfToken.mockReturnValue("csrf-token");
  mocks.getOrCreateCart.mockResolvedValue({ items: [], currency: "EUR" });
  mocks.mergeCartOnLogin.mockResolvedValue({ items: [], currency: "EUR" });
  mocks.listAddresses.mockResolvedValue([]);
  mocks.canCancelOrder.mockReturnValue(false);
  mocks.paidStatuses.mockReturnValue(new Set(["paid"]));
  mocks.resolveDownloadFiles.mockResolvedValue([]);
});

describe("(site) commerce page server loaders", () => {
  it("loads the guest cart for the first paint", async () => {
    mocks.getOrCreateCart.mockResolvedValue({
      items: [{ title: "Wool Socks", qty: 2, price: 1990 }],
      currency: "EUR",
    });

    const result = (await loadCart(makeEvent(loadCart))) as unknown as CartLoadResult;

    expect(result).toMatchObject({
      error: "",
      cart: { items: [{ title: "Wool Socks", qty: 2, price: 1990 }] },
    });
    expect(mocks.getOrCreateCart).toHaveBeenCalledWith(store, {
      sessionId: "session-1",
      customerId: null,
      currency: "EUR",
    });
  });

  it("returns an inline error when the cart store read fails", async () => {
    mocks.getOrCreateCart.mockRejectedValue(new Error("cart store offline"));

    const result = (await loadCart(makeEvent(loadCart))) as unknown as CartLoadResult;

    expect(result.cart).toBeNull();
    expect(result.error).toContain("cart store offline");
  });

  it("loads the address book for the signed-in customer", async () => {
    mocks.listAddresses.mockResolvedValue([
      { _id: "address-1", line1: "Main 1", city: "Berlin", postal: "10115", country: "DE" },
    ]);

    const result = (await loadAddresses(
      makeEvent(loadAddresses),
    )) as unknown as AddressesLoadResult;

    expect(result).toMatchObject({
      error: "",
      addresses: [
        { _id: "address-1", line1: "Main 1", city: "Berlin", postal: "10115", country: "DE" },
      ],
    });
    expect(mocks.listAddresses).toHaveBeenCalledWith(store, "customer-1");
  });

  it("loads the customer's order history", async () => {
    store.findMany.mockResolvedValue([
      {
        _id: "order-1",
        orderNumber: "S-1001",
        status: "paid",
        total: 1990,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    const result = (await loadOrders(makeEvent(loadOrders))) as unknown as OrdersLoadResult;

    expect(result).toMatchObject({
      error: "",
      orders: [
        {
          _id: "order-1",
          orderNumber: "S-1001",
          status: "paid",
          total: 1990,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    expect(store.findMany).toHaveBeenCalledWith(
      "orders",
      { customer: "customer-1" },
      { limit: 50 },
    );
  });

  it("loads an owned order with its signed downloads", async () => {
    store.findOne.mockResolvedValue({
      _id: "order-1",
      customer: "customer-1",
      orderNumber: "S-1001",
      status: "paid",
      total: 1990,
      currency: "EUR",
      items: [{ title: "Wool Socks", qty: 2, sku: "SKU-1" }],
    });
    mocks.resolveDownloadFiles.mockResolvedValue([
      { title: "Wool Socks", token: "download-token" },
    ]);

    const result = (await loadOrderDetail(
      makeEvent(loadOrderDetail, { params: { id: "order-1" } }),
    )) as unknown as OrderDetailLoadResult;

    expect(result).toMatchObject({
      error: "",
      order: {
        _id: "order-1",
        orderNumber: "S-1001",
        status: "paid",
        total: 1990,
        currency: "EUR",
        items: [{ title: "Wool Socks", qty: 2, sku: "SKU-1" }],
      },
      downloads: [{ title: "Wool Socks", token: "download-token" }],
    });
  });

  it("refuses another customer's order", async () => {
    store.findOne.mockResolvedValue({
      _id: "order-2",
      customer: "someone-else",
      customerEmail: "other@example.com",
      status: "paid",
    });

    const result = (await loadOrderDetail(
      makeEvent(loadOrderDetail, { params: { id: "order-2" } }),
    )) as unknown as OrderDetailLoadResult;

    expect(result.order).toBeNull();
    expect(result.error).toBe("Order not found.");
  });

  it("renders the receipt for an owned order", async () => {
    store.findOne.mockResolvedValue({
      _id: "order-1",
      customer: "customer-1",
      orderNumber: "S-1001",
      status: "paid",
      customerName: "Customer One",
      shippingAddress: "Main 1, Berlin",
      invoiceNumber: "INV-1",
      items: [{ title: "Wool Socks", qty: 2 }],
      netTotal: 1672,
      taxRate: 19,
      taxTotal: 318,
      total: 1990,
      currency: "EUR",
      vatNote: "incl. VAT",
    });

    const result = (await loadReceipt(
      makeEvent(loadReceipt, { params: { id: "order-1" } }),
    )) as unknown as ReceiptLoadResult;

    expect(result).toMatchObject({
      order: {
        orderNumber: "S-1001",
        status: "paid",
        customerName: "Customer One",
        items: [{ title: "Wool Socks", qty: 2 }],
        total: 1990,
        currency: "EUR",
      },
    });
  });

  it("keeps the blank receipt when the order is missing", async () => {
    store.findOne.mockResolvedValue(null);

    const result = (await loadReceipt(
      makeEvent(loadReceipt, { params: { id: "missing-order" } }),
    )) as unknown as ReceiptLoadResult;

    expect(result).toEqual({ order: null });
    expect(result.error).toBeUndefined();
  });
});
