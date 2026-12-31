/**
 * @file tests/unit/services/setup/setup-redis-probe.test.ts
 * @description The setup wizard's Redis probes must be stable on every outcome:
 * a single connection attempt (no infinite reconnect strategy), an "error"
 * listener attached before connect() (node-redis re-emits socket failures as an
 * EventEmitter "error" - without a listener that throws at process level), and
 * the client closed on EVERY exit path.
 *
 * The "redis" module is the boundary mock; the probe functions run for real.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

type ErrorListener = (err: Error) => void;

interface FakeClientOptions {
  url?: string;
  password?: string;
  socket?: {
    host?: string;
    port?: number;
    connectTimeout?: number;
    reconnectStrategy?: unknown;
  };
}

interface FakeClient {
  options: FakeClientOptions;
  on: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  listeners: Map<string, ErrorListener[]>;
}

const h = vi.hoisted(() => {
  const behaviour = {
    connectError: null as Error | null,
    pingError: null as Error | null,
    emitErrorOnConnect: null as Error | null,
  };

  const instances: FakeClient[] = [];

  function createClient(options: FakeClientOptions): FakeClient {
    const listeners = new Map<string, ErrorListener[]>();
    const client: FakeClient = {
      options,
      listeners,
      on: vi.fn((event: string, listener: ErrorListener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return client;
      }),
      connect: vi.fn(async () => {
        if (behaviour.emitErrorOnConnect) {
          // Mirrors node-redis: the socket error is re-emitted as "error" BEFORE
          // connect() rejects. EventEmitter semantics: no listener => throw.
          const list = listeners.get("error") ?? [];
          if (list.length === 0) throw behaviour.emitErrorOnConnect;
          for (const listener of list) listener(behaviour.emitErrorOnConnect);
        }
        if (behaviour.connectError) throw behaviour.connectError;
      }),
      ping: vi.fn(async () => {
        if (behaviour.pingError) throw behaviour.pingError;
        return "PONG";
      }),
      destroy: vi.fn(() => undefined),
    };
    instances.push(client);
    return client;
  }

  return { behaviour, instances, createClient };
});

vi.mock("redis", () => ({ createClient: h.createClient }));

import { checkRedis } from "@src/services/setup/setup-utils";
import { testRedisConnection } from "@src/services/setup/setup.server";

function onlyClient(): FakeClient {
  expect(h.instances).toHaveLength(1);
  return h.instances[0];
}

beforeEach(() => {
  h.instances.length = 0;
  h.behaviour.connectError = null;
  h.behaviour.pingError = null;
  h.behaviour.emitErrorOnConnect = null;
});

describe("testRedisConnection — probe contract", () => {
  it("connects, pings, reports latency and closes the client", async () => {
    const result = await testRedisConnection("localhost", 6379);

    expect(result).toMatchObject({ success: true, message: "Redis connected!" });
    if (result.success) expect(typeof result.latencyMs).toBe("number");
    const client = onlyClient();
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.ping).toHaveBeenCalledTimes(1);
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it("builds the URL from host/port and passes the password through", async () => {
    await testRedisConnection("redis.internal", 6380, "s3cret");

    const { options } = onlyClient();
    expect(options.url).toBe("redis://redis.internal:6380");
    expect(options.password).toBe("s3cret");
    expect(options.socket?.connectTimeout).toBe(5000);
  });

  it("defaults to localhost:6379 and leaves the password unset", async () => {
    await testRedisConnection();

    const { options } = onlyClient();
    expect(options.url).toBe("redis://localhost:6379");
    expect(options.password).toBeUndefined();
  });

  it("disables the infinite reconnect strategy so a dead host fails fast", async () => {
    await testRedisConnection("10.0.0.5", 6379);

    expect(onlyClient().options.socket?.reconnectStrategy).toBe(false);
  });

  it("attaches an error listener before connect() so socket errors cannot crash the process", async () => {
    const socketError = new Error("connect ECONNREFUSED 127.0.0.1:6379");
    h.behaviour.emitErrorOnConnect = socketError;
    h.behaviour.connectError = socketError;

    const result = await testRedisConnection();

    expect(result.success).toBe(false);
    const client = onlyClient();
    expect(client.on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(client.listeners.get("error")).toHaveLength(1);
    expect(client.on.mock.invocationCallOrder[0]).toBeLessThan(
      client.connect.mock.invocationCallOrder[0],
    );
  });

  it("closes the client when the connection is refused", async () => {
    h.behaviour.connectError = new Error("connect ECONNREFUSED 127.0.0.1:6379");

    const result = await testRedisConnection();

    expect(result).toEqual({
      success: false,
      error: "No Redis server is listening on that host and port.",
    });
    expect(onlyClient().destroy).toHaveBeenCalledTimes(1);
  });

  it("closes the client when Redis rejects the password", async () => {
    h.behaviour.connectError = new Error("WRONGPASS invalid username-password pair");

    const result = await testRedisConnection("localhost", 6379, "wrong");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe(
        "Redis rejected the password - check the password configured in redis.conf.",
      );
    }
    expect(onlyClient().destroy).toHaveBeenCalledTimes(1);
  });

  it("closes the client when PING fails after a successful connect", async () => {
    h.behaviour.pingError = new Error("Connection timeout");

    const result = await testRedisConnection();

    expect(result).toEqual({
      success: false,
      error: "Redis did not answer in time - check host, port and firewall.",
    });
    const client = onlyClient();
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it("returns the raw message for an unmapped failure", async () => {
    h.behaviour.connectError = new Error("something else");

    const result = await testRedisConnection();

    expect(result).toEqual({ success: false, error: "something else" });
  });
});

describe("checkRedis — local detection probe contract", () => {
  it("detects a local Redis without a password and closes the client", async () => {
    await expect(checkRedis()).resolves.toBe(true);

    const client = onlyClient();
    expect(client.options.socket?.host).toBe("localhost");
    expect(client.options.socket?.port).toBe(6379);
    expect(client.options.socket?.connectTimeout).toBe(1000);
    expect(client.options.socket?.reconnectStrategy).toBe(false);
    expect(client.destroy).toHaveBeenCalledTimes(1);
    expect(client.listeners.get("error")).toHaveLength(1);
  });

  it("treats NOAUTH as a detected Redis and still closes the client", async () => {
    h.behaviour.connectError = new Error("NOAUTH Authentication required.");

    await expect(checkRedis()).resolves.toBe(true);

    expect(onlyClient().destroy).toHaveBeenCalledTimes(1);
  });

  it("reports false and closes the client when nothing is listening", async () => {
    h.behaviour.connectError = new Error("connect ECONNREFUSED 127.0.0.1:6379");

    await expect(checkRedis()).resolves.toBe(false);

    expect(onlyClient().destroy).toHaveBeenCalledTimes(1);
  });

  it("does not throw when the socket emits an error before connect fails", async () => {
    const socketError = new Error("connect ECONNREFUSED 127.0.0.1:6379");
    h.behaviour.emitErrorOnConnect = socketError;
    h.behaviour.connectError = socketError;

    await expect(checkRedis()).resolves.toBe(false);
    expect(onlyClient().destroy).toHaveBeenCalledTimes(1);
  });
});
