/**
 * @file tests/unit/databases/cache-service-l2-connect-order.test.ts
 * @description Regression guard for the CacheService L2 Redis boot race.
 *
 * Features:
 * - no offline client is exposed while connect() is in flight
 * - failed connect logs the error and rolls back the client
 * - failed subscriber connect does not publish an offline subscriber
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@utils/logger";

type MockFn = ReturnType<typeof vi.fn>;

interface FakeRedisClient {
  isOpen: boolean;
  on: MockFn;
  handlers: Record<string, (err: unknown) => void>;
  connect: MockFn;
  destroy: MockFn;
  subscribe: MockFn;
  unsubscribe: MockFn;
  publish: MockFn;
}

type ConnectBehavior = (clientIndex: number, client: FakeRedisClient) => Promise<void>;

const redisMock = vi.hoisted(() => {
  const state: {
    clients: FakeRedisClient[];
    connectBehavior: ConnectBehavior;
  } = {
    clients: [],
    connectBehavior: async (_clientIndex, client) => {
      client.isOpen = true;
    },
  };

  const createClient = vi.fn((_options?: unknown) => {
    const client: FakeRedisClient = {
      isOpen: false,
      handlers: {},
      on: vi.fn((event: string, handler: (err: unknown) => void) => {
        client.handlers[event] = handler;
      }),
      connect: vi.fn(() => {
        const clientIndex = state.clients.indexOf(client);
        return state.connectBehavior(clientIndex, client);
      }),
      destroy: vi.fn(async () => {
        client.isOpen = false;
      }),
      subscribe: vi.fn(async () => undefined),
      unsubscribe: vi.fn(async () => undefined),
      publish: vi.fn(async () => 1),
    };
    state.clients.push(client);
    return client;
  });

  return { state, createClient };
});

vi.mock("redis", () => ({ createClient: redisMock.createClient }));

const REDIS_CONFIG = {
  USE_REDIS: true,
  REDIS_HOST: "127.0.0.1",
  REDIS_PORT: "6379",
};

async function loadCacheServiceClass() {
  const module = await import("@src/databases/cache/cache-service?bun-unmock=" + Date.now());
  return module.CacheService;
}

let services: Array<{ destroy: () => Promise<void> }> = [];

beforeEach(() => {
  redisMock.state.clients.length = 0;
  redisMock.createClient.mockClear();
  redisMock.state.connectBehavior = async (_clientIndex, client) => {
    client.isOpen = true;
  };
  vi.mocked(logger.error).mockClear();
  vi.mocked(logger.debug).mockClear();
});

afterEach(async () => {
  for (const service of services.splice(0)) {
    await service.destroy().catch(() => {});
  }
});

describe("CacheService L2 connect order", () => {
  it("does not expose an offline client while connect() is in flight", async () => {
    const CacheService = await loadCacheServiceClass();
    const service = new CacheService();
    services.push(service);

    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let finishConnect!: () => void;

    redisMock.state.connectBehavior = (clientIndex, client) => {
      if (clientIndex === 0) {
        signalStarted();
        return new Promise<void>((resolve) => {
          finishConnect = () => {
            client.isOpen = true;
            resolve();
          };
        });
      }
      client.isOpen = true;
      return Promise.resolve();
    };

    const initPromise = service.initializeL2(REDIS_CONFIG);
    await started;

    expect(service.getRedisClient()).toBeNull();
    expect(redisMock.state.clients[0]?.isOpen).toBe(false);
    await expect(service.get("boot-key")).resolves.toBeUndefined();
    expect(redisMock.state.clients[0]?.isOpen).toBe(false);

    finishConnect();
    await initPromise;

    expect(service.getRedisClient()).toBe(redisMock.state.clients[0]);
    expect(service.getRedisClient()?.isOpen).toBe(true);
  });

  it("destroys a failed client and exposes no offline client when connect() rejects", async () => {
    const CacheService = await loadCacheServiceClass();
    const service = new CacheService();
    services.push(service);

    redisMock.state.connectBehavior = async () => {
      throw new Error("ECONNREFUSED");
    };

    await service.initializeL2(REDIS_CONFIG);

    expect(service.getRedisClient()).toBeNull();
    const client = redisMock.state.clients[0];
    expect(client?.destroy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      "❌ L2 Cache Connection Failed",
      "ECONNREFUSED",
    );
  });

  it("does not publish an offline subscriber when its connect() rejects", async () => {
    const CacheService = await loadCacheServiceClass();
    const service = new CacheService();
    services.push(service);

    redisMock.state.connectBehavior = async (clientIndex, client) => {
      if (clientIndex === 1) throw new Error("sub-refused");
      client.isOpen = true;
    };

    await service.initializeL2(REDIS_CONFIG);

    expect(service.getRedisClient()).toBe(redisMock.state.clients[0]);
    expect(service.getRedisClient()?.isOpen).toBe(true);
    const subscriber = redisMock.state.clients[1];
    expect(subscriber?.destroy).toHaveBeenCalledTimes(1);
    expect(subscriber?.isOpen).toBe(false);
    expect((service as unknown as { subscriber: FakeRedisClient | null }).subscriber).toBeNull();
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      "❌ Redis Subscriber Failed",
      "sub-refused",
    );
  });

  it("destroys any previous L2 client and subscriber before reconnecting", async () => {
    const CacheService = await loadCacheServiceClass();
    const service = new CacheService();
    services.push(service);

    await service.initializeL2(REDIS_CONFIG);
    const firstClient = redisMock.state.clients[0]!;
    const firstSubscriber = redisMock.state.clients[1]!;
    redisMock.state.clients.length = 0;

    await service.initializeL2(REDIS_CONFIG);

    expect(firstClient.destroy).toHaveBeenCalledTimes(1);
    expect(firstSubscriber.destroy).toHaveBeenCalledTimes(1);
    expect(service.getRedisClient()).toBe(redisMock.state.clients[0]);
  });

  it("logs debug when destroying a failed L2 client throws", async () => {
    const CacheService = await loadCacheServiceClass();
    const service = new CacheService();
    services.push(service);

    redisMock.state.connectBehavior = async (clientIndex, client) => {
      if (clientIndex === 0) {
        client.destroy.mockImplementationOnce(() => {
          throw new Error("destroy-failed");
        });
        throw new Error("ECONNREFUSED");
      }
      client.isOpen = true;
    };

    await service.initializeL2(REDIS_CONFIG);

    expect(service.getRedisClient()).toBeNull();
    expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(
      "Redis L2 destroy after failed connect",
      expect.any(Error),
    );
  });

  it("logs debug when a failed subscriber destroy throws", async () => {
    const CacheService = await loadCacheServiceClass();
    const service = new CacheService();
    services.push(service);

    redisMock.state.connectBehavior = async (clientIndex, client) => {
      if (clientIndex === 1) {
        client.destroy.mockImplementationOnce(() => {
          throw new Error("sub-destroy-failed");
        });
        throw new Error("sub-refused");
      }
      client.isOpen = true;
    };

    await service.initializeL2(REDIS_CONFIG);

    expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(
      "Redis subscriber destroy after failed connect",
      expect.any(Error),
    );
  });

  it("logs L2 client and subscriber error events", async () => {
    const CacheService = await loadCacheServiceClass();
    const service = new CacheService();
    services.push(service);

    await service.initializeL2(REDIS_CONFIG);
    const [client, subscriber] = redisMock.state.clients;
    client?.handlers.error?.(new Error("l2-drop"));
    subscriber?.handlers.error?.(new Error("sub-drop"));

    expect(vi.mocked(logger.error)).toHaveBeenCalledWith("Redis L2 Error:", "l2-drop");
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith("Redis Subscriber Error:", "sub-drop");
  });
});
