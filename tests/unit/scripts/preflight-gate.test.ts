/**
 * @file tests/unit/scripts/preflight-gate.test.ts
 * @description Unit tests for the preflight gate's pure Redis decision and the
 * environment doctor's pure summary helper.
 *
 * The probe itself opens a socket and the doctor touches ports and the
 * filesystem, so only the deterministic resolution, log redaction and check
 * aggregation are covered here; the PING path is exercised by running
 * `bun run scripts/dev/preflight-gate.ts` with and without a local Redis.
 */

import { describe, expect, it } from "vitest";
import { summarizeChecks, type CheckResult } from "../../../scripts/doctor";
import {
  LOCAL_REDIS_URL,
  redactRedisUrl,
  resolveRedisUrl,
} from "../../../scripts/dev/preflight-gate";

describe("resolveRedisUrl", () => {
  it("prefers an explicit TEST_REDIS_URL, even when no local Redis answered", () => {
    const explicit = "redis://:explicit@127.0.0.1:6380/3";
    const resolution = resolveRedisUrl(
      { TEST_REDIS_URL: explicit },
      { reachable: false, error: "nothing listening on 127.0.0.1:6379" },
    );

    expect(resolution).toEqual({ ok: true, url: explicit, source: "env" });
  });

  it("falls back to the local default when TEST_REDIS_URL is unset and local Redis answers", () => {
    expect(resolveRedisUrl({}, { reachable: true })).toEqual({
      ok: true,
      url: LOCAL_REDIS_URL,
      source: "local-default",
    });

    // A blank/whitespace-only variable counts as unset.
    expect(resolveRedisUrl({ TEST_REDIS_URL: "   " }, { reachable: true })).toEqual({
      ok: true,
      url: LOCAL_REDIS_URL,
      source: "local-default",
    });
  });

  it("keeps the actionable error when TEST_REDIS_URL is unset and the probe fails", () => {
    const resolution = resolveRedisUrl(
      { TEST_REDIS_URL: "" },
      { reachable: false, error: "nothing listening on 127.0.0.1:6379" },
    );

    expect(resolution.ok).toBe(false);
    if (resolution.ok) return; // narrows the union for the assertions below

    expect(resolution.message).toContain("TEST_REDIS_URL is not set");
    expect(resolution.message).toContain("nothing listening on 127.0.0.1:6379");
    expect(resolution.message).toContain(LOCAL_REDIS_URL);
    expect(resolution.hint).toContain('export TEST_REDIS_URL="redis://');
    expect(resolution.hint).toContain("REDIS_PASSWORD");
  });
});

describe("redactRedisUrl", () => {
  const password = "supersecret";

  it("never renders the password of a URL", () => {
    const redacted = redactRedisUrl(`redis://:${password}@127.0.0.1:6379/15`);

    expect(redacted).toBe(LOCAL_REDIS_URL);
    expect(redacted).not.toContain(password);
  });

  it("keeps a username that is not a credential", () => {
    expect(redactRedisUrl(`redis://app:${password}@redis.internal:6380/2`)).toBe(
      "redis://app@redis.internal:6380/2",
    );
  });

  it("does not echo an unparseable value (which might carry a secret)", () => {
    const malformed = `redis://:${password}@not a url`;

    expect(redactRedisUrl(malformed)).toBe("<invalid redis url>");
    expect(redactRedisUrl(malformed)).not.toContain(password);
  });

  it("keeps resolution messages free of an explicit URL password", () => {
    // The failure message is built from the local default, never the explicit
    // URL, and display helpers go through redaction.
    const resolution = resolveRedisUrl({ TEST_REDIS_URL: "" }, { reachable: false });
    expect(JSON.stringify(resolution)).not.toContain(password);
    expect(redactRedisUrl(`redis://:${password}@127.0.0.1:6379/15`)).not.toContain(password);
  });
});

function checkResult(status: CheckResult["status"]): CheckResult {
  return { id: status, label: status, status };
}

describe("summarizeChecks", () => {
  it("counts failures and warnings separately", () => {
    expect(
      summarizeChecks([
        checkResult("pass"),
        checkResult("warn"),
        checkResult("fail"),
        checkResult("warn"),
      ]),
    ).toEqual({ failed: 1, warned: 2 });
  });

  it("returns zeroes for a clean report", () => {
    expect(summarizeChecks([checkResult("pass"), checkResult("pass")])).toEqual({
      failed: 0,
      warned: 0,
    });
  });

  it("treats an empty report as clean", () => {
    expect(summarizeChecks([])).toEqual({ failed: 0, warned: 0 });
  });
});
