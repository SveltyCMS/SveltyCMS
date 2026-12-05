/**
 * @file tests/unit/utils/request-test-secret.test.ts
 * @description The test-mode bypass is process-wide only when the request also
 * carries the per-request `x-test-secret`, or is a genuine loopback harness
 * request (loopback client address AND loopback Host).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { getClientIp, hasValidTestSecret, isTestBypassRequest } from "@utils/hook-utils";

const saved = {
  TEST_MODE: process.env.TEST_MODE,
  TEST_API_SECRET: process.env.TEST_API_SECRET,
};

function event(
  headers: Record<string, string> = {},
  ip = "198.51.100.10",
  host = "cms.example.com",
) {
  return {
    request: new Request(`http://${host}/api/collections`, { headers }),
    url: new URL(`http://${host}/api/collections`),
    locals: {},
    getClientAddress: () => ip,
  } as never;
}

afterEach(() => {
  if (saved.TEST_MODE === undefined) delete process.env.TEST_MODE;
  else process.env.TEST_MODE = saved.TEST_MODE;
  if (saved.TEST_API_SECRET === undefined) delete process.env.TEST_API_SECRET;
  else process.env.TEST_API_SECRET = saved.TEST_API_SECRET;
  vi.restoreAllMocks();
});

describe("test-mode request credential", () => {
  it("rejects a request with no secret configured", () => {
    process.env.TEST_MODE = "true";
    delete process.env.TEST_API_SECRET;
    expect(hasValidTestSecret(event())).toBe(false);
    expect(isTestBypassRequest(event())).toBe(false);
  });

  it("rejects a bare flag with no request header", () => {
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "harness-secret";
    expect(hasValidTestSecret(event())).toBe(false);
    expect(isTestBypassRequest(event())).toBe(false);
  });

  it("rejects a wrong or truncated secret", () => {
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "harness-secret";
    expect(hasValidTestSecret(event({ "x-test-secret": "wrong" }))).toBe(false);
    expect(hasValidTestSecret(event({ "x-test-secret": "harness-secre" }))).toBe(false);
  });

  it("accepts the matching per-request secret", () => {
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "harness-secret";
    expect(hasValidTestSecret(event({ "x-test-secret": "harness-secret" }))).toBe(true);
    expect(isTestBypassRequest(event({ "x-test-secret": "harness-secret" }))).toBe(true);
  });

  it("does not bypass when the process flag is off, even with the secret", () => {
    process.env.TEST_MODE = "false";
    process.env.TEST_API_SECRET = "harness-secret";
    expect(isTestBypassRequest(event({ "x-test-secret": "harness-secret" }))).toBe(false);
  });

  it("accepts a loopback harness request without the header", () => {
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "harness-secret";
    expect(isTestBypassRequest(event({}, "127.0.0.1", "127.0.0.1"))).toBe(true);
    expect(isTestBypassRequest(event({}, "::1", "localhost"))).toBe(true);
  });

  it("rejects a public Host even when the socket is loopback (same-host proxy)", () => {
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "harness-secret";
    expect(isTestBypassRequest(event({}, "127.0.0.1", "cms.example.com"))).toBe(false);
  });

  it("rejects a remote client on a loopback Host", () => {
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "harness-secret";
    expect(isTestBypassRequest(event({}, "198.51.100.10", "127.0.0.1"))).toBe(false);
  });

  it("uses the real client address when no request secret is presented", () => {
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "harness-secret";
    const real = event({}, "198.51.100.10");
    expect(getClientIp(real)).toBe("198.51.100.10");
    const harness = event({ "x-test-secret": "harness-secret" });
    expect(getClientIp(harness)).toBe("127.0.0.1");
  });
});
