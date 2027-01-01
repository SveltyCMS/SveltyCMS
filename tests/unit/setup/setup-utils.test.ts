/**
 * @file tests/unit/setup/setup-utils.test.ts
 * @description Unit tests for the setup URL normalizer and the Redis probe helpers.
 *
 * Setup seeds `HOST_PROD` with the vendor placeholder `https://sveltycms.com`.
 * The wizard must replace it with the operator's real origin on completion, and
 * never persist a malformed or non-http(s) value. `normalizeProductionUrl` is
 * the single gate deciding whether a wizard value is worth persisting.
 */

import {
  checkRedis,
  describeRedisError,
  normalizeProductionUrl,
} from "@src/services/setup/setup-utils";
import { describe, expect, it, vi } from "vitest";

const redisMock = vi.hoisted(() => ({
  on: vi.fn(),
  connect: vi.fn(),
  ping: vi.fn(),
  destroy: vi.fn(),
}));

vi.mock("redis", () => ({
  createClient: () => redisMock,
}));

describe("normalizeProductionUrl", () => {
  it.each([
    ["http://localhost:5180", "http://localhost:5180"],
    ["http://127.0.0.1:5173", "http://127.0.0.1:5173"],
    ["https://cms.example.com/admin", "https://cms.example.com"],
    ["  https://cms.example.com  ", "https://cms.example.com"],
    ["https://cms.example.com/", "https://cms.example.com"],
  ])("normalizes %s to the bare origin", (raw, expected) => {
    expect(normalizeProductionUrl(raw)).toBe(expected);
  });

  it.each([
    "ftp://cms.example.com",
    "javascript:alert(1)",
    "",
    "   ",
    undefined,
    null,
    123,
    "not a url",
    "localhost:5180",
  ])("rejects %s", (raw) => {
    expect(normalizeProductionUrl(raw)).toBeNull();
  });
});

describe("describeRedisError", () => {
  it("turns node-redis NOAUTH handshake noise into an actionable message", () => {
    for (const raw of [
      "NOAUTH Authentication required.",
      "NOAUTH HELLO must be called with the client already authenticated, otherwise the AUTH command can be used to authenticate the client",
    ]) {
      expect(describeRedisError(raw)).toContain("requires a password");
    }
  });

  it("names a rejected password, a passwordless server, a missing server and a timeout", () => {
    expect(describeRedisError("WRONGPASS invalid username-password pair")).toContain(
      "rejected the password",
    );
    expect(describeRedisError("ERR Client sent AUTH, but no password is set")).toContain(
      "clear the password field",
    );
    expect(describeRedisError("connect ECONNREFUSED 127.0.0.1:6379")).toContain("No Redis server");
    expect(describeRedisError("Connection timeout")).toContain("did not answer in time");
  });

  it("passes an unknown error through unchanged", () => {
    expect(describeRedisError("something else")).toBe("something else");
  });
});

describe("checkRedis", () => {
  it("treats a password-protected local Redis (NOAUTH) as detected", async () => {
    redisMock.connect.mockRejectedValueOnce(new Error("NOAUTH Authentication required."));
    await expect(checkRedis()).resolves.toBe(true);
  });

  it("reports absence when nothing listens on the local port", async () => {
    redisMock.connect.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:6379"));
    await expect(checkRedis()).resolves.toBe(false);
  });

  it("reports a reachable local Redis as detected", async () => {
    redisMock.connect.mockResolvedValueOnce(undefined);
    redisMock.ping.mockResolvedValueOnce("PONG");
    redisMock.destroy.mockResolvedValueOnce(undefined);
    await expect(checkRedis()).resolves.toBe(true);
  });

  it("treats a connected server whose PING fails as not detected", async () => {
    // The probe must await the PING: a server that accepts the handshake but
    // cannot answer must not be suggested as a working local Redis.
    redisMock.connect.mockResolvedValueOnce(undefined);
    redisMock.ping.mockRejectedValueOnce(new Error("Connection timeout"));
    await expect(checkRedis()).resolves.toBe(false);
  });
});
