/**
 * @file tests/unit/security/egress-guard-bun-transport.test.ts
 * @description Focused coverage for the pinned HTTP transports in `egress-guard`:
 * Bun direct-IP `node:http`/`node:https` fetch wrapper, pinned-lookup fail-closed
 * checks, DNS pinning after resolution, and test-only localhost origins.
 *
 * Features:
 * - request header synthesis (Host / Content-Length), body forwarding, array headers
 * - null-body statuses, stream error/cancel propagation, abort handling
 * - pinnedLookup rejection for blocked pinned addresses (single + `all` shapes)
 * - `getPinnedFetch` Bun runtime selection success and fail-closed transport error
 * - DNS-resolved hostname pinning and `allowTestEgressOrigin` localhost pinning
 */

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeRequest extends EventEmitter {
  write: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

interface FakeResponse extends EventEmitter {
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string | string[] | undefined>;
  resume: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  httpRequest:
    vi.fn<
      (options: Record<string, unknown>, callback: (res: FakeResponse) => void) => FakeRequest
    >(),
  httpsRequest:
    vi.fn<
      (options: Record<string, unknown>, callback: (res: FakeResponse) => void) => FakeRequest
    >(),
  dnsLookup:
    vi.fn<
      (
        hostname: string,
        opts?: { all?: boolean },
      ) => Promise<Array<{ address: string; family: number }>>
    >(),
}));

vi.mock("node:dns/promises", () => ({
  default: { lookup: mocks.dnsLookup },
  lookup: mocks.dnsLookup,
}));

function makeFakeRequest(): FakeRequest {
  const req = new EventEmitter() as FakeRequest;
  req.write = vi.fn();
  req.end = vi.fn();
  req.destroy = vi.fn((err?: Error) => {
    if (err && req.listenerCount("error") > 0) req.emit("error", err);
  });
  return req;
}

function makeFakeResponse(
  statusCode: number,
  headers: Record<string, string | string[] | undefined> = {},
  statusMessage = "OK",
): FakeResponse {
  const res = new EventEmitter() as FakeResponse;
  res.statusCode = statusCode;
  res.statusMessage = statusMessage;
  res.headers = headers;
  res.resume = vi.fn();
  res.destroy = vi.fn();
  return res;
}

async function loadGuard(options: { brokenHttp?: boolean } = {}) {
  vi.resetModules();
  if (options.brokenHttp) {
    vi.doMock("node:http", () => {
      throw new Error("node:http unavailable for test");
    });
  } else {
    vi.doMock("node:http", () => ({
      default: { request: mocks.httpRequest },
      request: mocks.httpRequest,
    }));
  }
  vi.doMock("node:https", () => ({
    default: { request: mocks.httpsRequest },
    request: mocks.httpsRequest,
  }));
  return import("@utils/egress-guard");
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

async function withBunRuntime<T>(fn: () => Promise<T>): Promise<T> {
  const versions = process.versions as Record<string, string | undefined>;
  const descriptor = Object.getOwnPropertyDescriptor(versions, "bun");
  Object.defineProperty(versions, "bun", {
    value: "1.2.0-test",
    configurable: true,
    enumerable: true,
    writable: true,
  });
  try {
    return await fn();
  } finally {
    if (descriptor) Object.defineProperty(versions, "bun", descriptor);
    else delete versions.bun;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.httpRequest.mockReset();
  mocks.httpsRequest.mockReset();
  mocks.dnsLookup.mockReset();
});

describe("createBunPinnedFetch — direct-IP pinned transport", () => {
  it("sets Host and Content-Length, forwards the body, appends array headers, and streams the response", async () => {
    const { createBunPinnedFetch, pinDnsResolution } = await loadGuard();
    const captured: { options?: Record<string, unknown> } = {};
    const req = makeFakeRequest();
    const res = makeFakeResponse(
      201,
      { "x-multi": ["alpha", "beta"], "x-single": "gamma", "x-empty": undefined },
      "Created",
    );
    mocks.httpsRequest.mockImplementation((options, callback) => {
      captured.options = options;
      req.end.mockImplementation(() => {
        queueMicrotask(() => {
          callback(res);
          queueMicrotask(() => {
            res.emit("data", Buffer.from("streamed-"));
            res.emit("data", Buffer.from("ok"));
            res.emit("end");
          });
        });
      });
      return req;
    });

    pinDnsResolution("bun-upload.invalid", "93.184.216.34", 4, false);
    const bunFetch = await createBunPinnedFetch();
    const response = await bunFetch(new URL("https://bun-upload.invalid:8443/upload?q=1"), {
      method: "POST",
      headers: { "X-Test": "1" },
      body: "payload",
    });

    expect(response.status).toBe(201);
    expect(await response.text()).toBe("streamed-ok");
    expect(response.headers.get("x-multi")).toContain("alpha");
    expect(response.headers.get("x-multi")).toContain("beta");
    expect(response.headers.get("x-single")).toBe("gamma");

    const options = captured.options as Record<string, unknown>;
    expect(options.host).toBe("93.184.216.34");
    expect(options.family).toBe(4);
    expect(options.port).toBe("8443");
    expect(options.servername).toBe("bun-upload.invalid");
    expect(options.path).toBe("/upload?q=1");
    expect(options.method).toBe("POST");
    const headers = options.headers as Record<string, string>;
    expect(headers.host).toBe("bun-upload.invalid:8443");
    expect(headers["content-length"]).toBe("7");
    expect(headers["X-Test"]).toBe("1");
    expect(req.write).toHaveBeenCalledWith(Buffer.from("payload"));
    expect(req.end).toHaveBeenCalledTimes(1);
  });

  it("uses plain HTTP transport and returns a null body for 204 responses", async () => {
    const { createBunPinnedFetch, pinDnsResolution } = await loadGuard();
    const captured: { options?: Record<string, unknown> } = {};
    const req = makeFakeRequest();
    const res = makeFakeResponse(204, { "x-empty": "yes" });
    mocks.httpRequest.mockImplementation((options, callback) => {
      captured.options = options;
      req.end.mockImplementation(() => {
        queueMicrotask(() => callback(res));
      });
      return req;
    });

    pinDnsResolution("bun-http.invalid", "93.184.216.34", 4, false);
    const bunFetch = await createBunPinnedFetch();
    const response = await bunFetch("http://bun-http.invalid/empty", { method: "GET" });

    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(res.resume).toHaveBeenCalledTimes(1);
    expect(captured.options?.port).toBe(80);
    expect(captured.options?.servername).toBeUndefined();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
  });

  it("propagates upstream response stream errors to the body reader", async () => {
    const { createBunPinnedFetch, pinDnsResolution } = await loadGuard();
    const req = makeFakeRequest();
    const res = makeFakeResponse(200, { "content-type": "text/plain" });
    mocks.httpsRequest.mockImplementation((_options, callback) => {
      req.end.mockImplementation(() => {
        queueMicrotask(() => {
          callback(res);
          res.emit("error", new Error("stream boom"));
        });
      });
      return req;
    });

    pinDnsResolution("bun-stream-error.invalid", "93.184.216.34", 4, false);
    const bunFetch = await createBunPinnedFetch();
    const response = await bunFetch("https://bun-stream-error.invalid/stream", {
      method: "GET",
    });

    await expect(response.text()).rejects.toThrow(/stream boom/);
  });

  it("destroys the upstream response when the body stream is cancelled", async () => {
    const { createBunPinnedFetch, pinDnsResolution } = await loadGuard();
    const req = makeFakeRequest();
    const res = makeFakeResponse(200, {});
    mocks.httpsRequest.mockImplementation((_options, callback) => {
      req.end.mockImplementation(() => {
        queueMicrotask(() => callback(res));
      });
      return req;
    });

    pinDnsResolution("bun-cancel.invalid", "93.184.216.34", 4, false);
    const bunFetch = await createBunPinnedFetch();
    const response = await bunFetch("https://bun-cancel.invalid/file", { method: "GET" });

    await response.body?.cancel();
    expect(res.destroy).toHaveBeenCalledTimes(1);
  });

  it("aborts pre-aborted and in-flight requests and removes the abort listener on close", async () => {
    const { createBunPinnedFetch, pinDnsResolution } = await loadGuard();
    pinDnsResolution("bun-abort.invalid", "93.184.216.34", 4, false);
    const bunFetch = await createBunPinnedFetch();

    const preAbortedReq = makeFakeRequest();
    mocks.httpsRequest.mockImplementationOnce(() => preAbortedReq);
    const preController = new AbortController();
    preController.abort(new Error("already aborted"));
    const pending = bunFetch("https://bun-abort.invalid/pre", {
      method: "GET",
      signal: preController.signal,
    });
    void pending.catch(() => undefined);
    await flushMicrotasks();
    expect(preAbortedReq.destroy).toHaveBeenCalledTimes(1);
    const [abortReason] = preAbortedReq.destroy.mock.calls[0] as [Error];
    expect(abortReason.message).toBe("already aborted");
    expect(preAbortedReq.end).not.toHaveBeenCalled();

    const inFlightReq = makeFakeRequest();
    mocks.httpsRequest.mockImplementationOnce(() => inFlightReq);
    const controller = new AbortController();
    const removeListenerSpy = vi.spyOn(controller.signal, "removeEventListener");
    const inFlight = bunFetch("https://bun-abort.invalid/inflight", {
      method: "GET",
      signal: controller.signal,
    });
    await flushMicrotasks();
    controller.abort("string-reason");
    await expect(inFlight).rejects.toThrow(/Request aborted/);
    expect(inFlightReq.destroy).toHaveBeenCalledTimes(1);
    inFlightReq.emit("close");
    expect(removeListenerSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

describe("pinnedLookup — blocked pinned addresses", () => {
  it("fails closed for a blocked pin in both single and all lookup shapes", async () => {
    const { createNodePinnedFetch, pinDnsResolution } = await loadGuard();
    const captured: { options?: Record<string, unknown> } = {};
    mocks.httpRequest.mockImplementation((options) => {
      captured.options = options;
      const req = makeFakeRequest();
      req.end.mockImplementation(() => {
        const lookup = options.lookup as (
          host: string,
          lookupOpts: { all?: boolean },
          cb: (
            err: Error | null,
            address: string | Array<{ address: string; family: number }>,
            family?: number,
          ) => void,
        ) => void;
        lookup("blocked-pin.invalid", { all: false }, (err, address) => {
          if (err) req.emit("error", err);
          else req.emit("error", new Error(`unexpected address: ${String(address)}`));
        });
      });
      return req;
    });

    pinDnsResolution("blocked-pin.invalid", "10.0.0.9", 4, false);
    const nodeFetch = await createNodePinnedFetch();
    await expect(nodeFetch("http://blocked-pin.invalid/proof", { method: "GET" })).rejects.toThrow(
      /Pinned address is blocked/,
    );

    const options = captured.options as Record<string, unknown>;
    const lookup = options.lookup as (
      host: string,
      lookupOpts: { all?: boolean },
      cb: (
        err: Error | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void,
    ) => void;
    const allResult = await new Promise<{ err: Error | null; address: unknown }>((resolve) => {
      lookup("blocked-pin.invalid", { all: true }, (err, address) => resolve({ err, address }));
    });
    expect(allResult.err?.message).toMatch(/Pinned address is blocked/);
    expect(allResult.address).toEqual([]);
  });
});

describe("validateEgressUrl — pinning paths", () => {
  it("pins loopback for a test-registered localhost origin", async () => {
    const { allowTestEgressOrigin, validateEgressUrl, getPinnedDnsResolution } = await loadGuard();
    const dispose = allowTestEgressOrigin("http://localhost:43231");
    try {
      await expect(
        validateEgressUrl("http://localhost:43231/.well-known/openid-configuration", {
          allowHttp: false,
        }),
      ).resolves.toBeTruthy();
      const pinned = getPinnedDnsResolution("localhost");
      expect(pinned?.address).toBe("127.0.0.1");
      expect(pinned?.family).toBe(4);
      expect(pinned?.allowPrivate).toBe(true);
    } finally {
      dispose();
    }
  });

  it("pins the first safe resolved address after a DNS lookup", async () => {
    const { validateEgressUrl, getPinnedDnsResolution } = await loadGuard();
    mocks.dnsLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);

    await expect(validateEgressUrl("https://public-host.invalid/cdn")).resolves.toBeTruthy();

    expect(mocks.dnsLookup).toHaveBeenCalledWith("public-host.invalid", { all: true });
    const pinned = getPinnedDnsResolution("public-host.invalid");
    expect(pinned?.address).toBe("93.184.216.34");
    expect(pinned?.family).toBe(4);
    expect(pinned?.allowPrivate).toBe(false);
  });
});

describe("getPinnedFetch — Bun runtime selection", () => {
  it("uses createBunPinnedFetch for safeFetch under the Bun runtime", async () => {
    const guard = await loadGuard();
    const req = makeFakeRequest();
    const res = makeFakeResponse(200, { "content-type": "application/json" });
    mocks.httpsRequest.mockImplementation((_options, callback) => {
      req.end.mockImplementation(() => {
        queueMicrotask(() => {
          callback(res);
          queueMicrotask(() => {
            res.emit("data", Buffer.from(JSON.stringify({ ok: true })));
            res.emit("end");
          });
        });
      });
      return req;
    });

    await withBunRuntime(async () => {
      const result = await guard.safeFetch("https://1.1.1.1/bun-test", { timeoutMs: 2000 });
      expect(result.success).toBe(true);
      expect(result.status).toBe(200);
      expect(result.body).toBe('{"ok":true}');
    });
    expect(mocks.httpsRequest).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the Bun pinned transport cannot initialize", async () => {
    const guard = await loadGuard({ brokenHttp: true });
    await withBunRuntime(async () => {
      const result = await guard.safeFetch("https://1.1.1.1/bun-fail", { timeoutMs: 2000 });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/DNS-pinned HTTP transport unavailable/);
    });
  });
});
