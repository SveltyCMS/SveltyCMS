/**
 * @file tests/unit/security/submission-guard.test.ts
 * @description Real behaviour of the HTML form double-submit / replay guard.
 *
 * The guard had 0% unit coverage because it was only imported by the security
 * middleware. These tests exercise the real CSPRNG generator, the RFC 9562 v7
 * bit checks, the sliding-TTL replay cache, and its bounded-eviction policy.
 *
 * ### Features:
 * - generated IDs are valid RFC 9562 v7 UUIDs and unique
 * - structural validation rejects v1/v4, bad variants, wrong delimiters and non-hex
 * - first submission accepted, replay rejected, expiry re-accepted
 * - lazy pruning and the 10k capacity ceiling
 * - token channel decision rule: only `X-Submission-Guard`/`_sub_token` engage the guard
 * - replay keys are scoped per tenant+route+token
 * - the retired `_id` heuristic never engages the guard
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SUBMISSION_CACHE_ENTRIES,
  SUBMISSION_GUARD_HEADER,
  SUBMISSION_ID_TTL_MS,
  SUBMISSION_TOKEN_PARAM,
  clearSubmissionGuardWarnings,
  clearSubmissionReplayCache,
  decideSubmissionGuard,
  generateSubmissionId,
  getSubmissionCacheStats,
  isValidSubmissionId,
  markSubmissionSeen,
  pruneExpiredSubmissions,
  submissionReplayKey,
  warnRecordIdWithoutToken,
} from "@utils/security/submission-guard";
import { logger } from "@utils/logger";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe("generateSubmissionId", () => {
  it("returns a valid, unique RFC 9562 v7 UUID", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const id = generateSubmissionId();
      expect(id).toMatch(UUID_V7);
      expect(isValidSubmissionId(id)).toBe(true);
      ids.add(id);
    }
    expect(ids.size).toBe(100);
  });
});

describe("isValidSubmissionId", () => {
  it("accepts v7 UUIDs with an RFC 4122 variant", () => {
    expect(isValidSubmissionId("018f4f8e-7b3a-7c2b-8d4e-1234567890ab")).toBe(true);
    expect(isValidSubmissionId("018F4F8E-7B3A-7C2B-BD4E-1234567890AB")).toBe(true);
  });

  it("rejects non-strings, wrong lengths, and bad delimiters", () => {
    expect(isValidSubmissionId(undefined)).toBe(false);
    expect(isValidSubmissionId(null)).toBe(false);
    expect(isValidSubmissionId(123)).toBe(false);
    expect(isValidSubmissionId("")).toBe(false);
    expect(isValidSubmissionId("018f4f8e-7b3a-7c2b-8d4e-1234567890a")).toBe(false);
    expect(isValidSubmissionId("018f4f8e_7b3a_7c2b_8d4e_1234567890ab")).toBe(false);
  });

  it("rejects non-v7 versions and non-RFC variants", () => {
    // version nibble 4 (UUIDv4)
    expect(isValidSubmissionId("018f4f8e-7b3a-4c2b-8d4e-1234567890ab")).toBe(false);
    // variant nibble c/d/e/f (not 10xx)
    expect(isValidSubmissionId("018f4f8e-7b3a-7c2b-cd4e-1234567890ab")).toBe(false);
    expect(isValidSubmissionId("018f4f8e-7b3a-7c2b-ed4e-1234567890ab")).toBe(false);
  });

  it("rejects non-hex characters", () => {
    expect(isValidSubmissionId("018f4f8e-7b3a-7c2b-8d4e-1234567890zz")).toBe(false);
    expect(isValidSubmissionId("018f4f8e-7b3a-7c2b-8d4e-1234567890a ")).toBe(false);
  });
});

describe("submission replay cache", () => {
  beforeEach(() => {
    clearSubmissionReplayCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearSubmissionReplayCache();
  });

  it("accepts the first submission and rejects a replay", () => {
    const id = generateSubmissionId();
    expect(markSubmissionSeen(id)).toBe(true);
    expect(markSubmissionSeen(id)).toBe(false);
    expect(getSubmissionCacheStats().size).toBe(1);
  });

  it("accepts the same id after its TTL expires", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-18T12:00:00Z"));

    const id = generateSubmissionId();
    expect(markSubmissionSeen(id, 1_000)).toBe(true);
    expect(markSubmissionSeen(id, 1_000)).toBe(false);

    vi.setSystemTime(new Date("2026-10-18T12:00:02Z"));
    expect(markSubmissionSeen(id, 1_000)).toBe(true);
  });

  it("uses the documented 60s default TTL", () => {
    expect(SUBMISSION_ID_TTL_MS).toBe(60_000);
  });

  it("prunes expired entries and reports how many were removed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-18T12:00:00Z"));

    expect(markSubmissionSeen("a", 1_000)).toBe(true);
    expect(markSubmissionSeen("b", 1_000)).toBe(true);
    expect(markSubmissionSeen("c", 60_000)).toBe(true);

    vi.setSystemTime(new Date("2026-10-18T12:00:02Z"));
    expect(pruneExpiredSubmissions()).toBe(2);
    expect(getSubmissionCacheStats()).toEqual({
      size: 1,
      maxCapacity: MAX_SUBMISSION_CACHE_ENTRIES,
    });
  });

  it("stays bounded when the cache is full of live entries", () => {
    for (let i = 0; i < MAX_SUBMISSION_CACHE_ENTRIES; i++) {
      markSubmissionSeen(`live-${i}`);
    }
    expect(getSubmissionCacheStats().size).toBe(MAX_SUBMISSION_CACHE_ENTRIES);

    markSubmissionSeen("one-more");
    expect(getSubmissionCacheStats().size).toBe(MAX_SUBMISSION_CACHE_ENTRIES);

    // The oldest key was evicted, so it is accepted again.
    expect(markSubmissionSeen("live-0")).toBe(true);
  });

  it("clears the cache on demand", () => {
    markSubmissionSeen(generateSubmissionId());
    expect(getSubmissionCacheStats().size).toBe(1);
    clearSubmissionReplayCache();
    expect(getSubmissionCacheStats().size).toBe(0);
  });
});

const params = (qs = "") => new URLSearchParams(qs);

describe("decideSubmissionGuard — explicit token channels only", () => {
  it("does not engage when no channel carries a token", () => {
    expect(decideSubmissionGuard(params(""))).toEqual({ engaged: false, reason: "no-token" });
    expect(decideSubmissionGuard(params("_id=posts"))).toEqual({
      engaged: false,
      reason: "no-token",
    });
  });

  it("never engages on _id in the URL, even when it is a genuine v7 uuid", () => {
    const id = generateSubmissionId();
    expect(isValidSubmissionId(id)).toBe(true);
    // The old heuristic engaged here. `_id` is a record id, so it must not.
    expect(decideSubmissionGuard(params(`_id=${id}`))).toEqual({
      engaged: false,
      reason: "no-token",
    });
  });

  it("never engages on a payload-shaped _id", () => {
    expect(decideSubmissionGuard(params("_id=AuditNotes")).engaged).toBe(false);
    expect(decideSubmissionGuard(params("_id=audit-notes")).engaged).toBe(false);
    expect(decideSubmissionGuard(params("_id=")).engaged).toBe(false);
  });

  it("does not engage on the retired opt-in marker", () => {
    // `_submission_guard=1` is gone: it never carried a token, so it is not a
    // channel any more.
    expect(decideSubmissionGuard(params("_submission_guard=1")).engaged).toBe(false);
  });

  it("engages on the _sub_token query parameter", () => {
    const id = generateSubmissionId();
    expect(decideSubmissionGuard(params(`${SUBMISSION_TOKEN_PARAM}=${id}`))).toEqual({
      engaged: true,
      submissionId: id,
      reason: "token",
    });
  });

  it("engages on the X-Submission-Guard header", () => {
    const id = generateSubmissionId();
    expect(decideSubmissionGuard(params(""), id)).toEqual({
      engaged: true,
      submissionId: id,
      reason: "token",
    });
    // Absent header (null) is "no token", an empty one is a declared-but-empty token.
    expect(decideSubmissionGuard(params(""), null).engaged).toBe(false);
    expect(decideSubmissionGuard(params(""), "")).toEqual({
      engaged: true,
      submissionId: null,
      reason: "token",
    });
  });

  it("accepts the same token on both channels", () => {
    const id = generateSubmissionId();
    expect(decideSubmissionGuard(params(`${SUBMISSION_TOKEN_PARAM}=${id}`), id)).toEqual({
      engaged: true,
      submissionId: id,
      reason: "token",
    });
  });

  it("fails closed when the two channels disagree", () => {
    const id = generateSubmissionId();
    const other = generateSubmissionId();
    expect(decideSubmissionGuard(params(`${SUBMISSION_TOKEN_PARAM}=${id}`), other)).toEqual({
      engaged: true,
      submissionId: null,
      reason: "conflict",
    });
  });

  it("passes a declared but malformed token through for format rejection", () => {
    expect(decideSubmissionGuard(params(`${SUBMISSION_TOKEN_PARAM}=not-a-uuid`))).toEqual({
      engaged: true,
      submissionId: "not-a-uuid",
      reason: "token",
    });
  });

  it("exposes the channel names the hook reads", () => {
    expect(SUBMISSION_TOKEN_PARAM).toBe("_sub_token");
    expect(SUBMISSION_GUARD_HEADER).toBe("x-submission-guard");
  });
});

describe("submissionReplayKey — per tenant+route scope", () => {
  it("composes tenant, route and token", () => {
    expect(submissionReplayKey("acme", "/login", "tok")).toBe("acme:/login:tok");
  });

  it("falls back to a default tenant in single-tenant mode", () => {
    expect(submissionReplayKey(undefined, "/login", "tok")).toBe("default:/login:tok");
    expect(submissionReplayKey(null, "/login", "tok")).toBe("default:/login:tok");
  });

  it("keeps the same token on two routes in two separate entries", () => {
    expect(submissionReplayKey("acme", "/login", "tok")).not.toBe(
      submissionReplayKey("acme", "/register", "tok"),
    );
    expect(submissionReplayKey("acme", "/login", "tok")).not.toBe(
      submissionReplayKey("other", "/login", "tok"),
    );
  });
});

describe("warnRecordIdWithoutToken", () => {
  beforeEach(() => {
    clearSubmissionGuardWarnings();
    vi.restoreAllMocks();
  });

  it("warns once per route in dev without throwing", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    expect(() => warnRecordIdWithoutToken("/config/collectionbuilder/new")).not.toThrow();
    warnRecordIdWithoutToken("/config/collectionbuilder/new");
    expect(warn).toHaveBeenCalledTimes(1);

    warnRecordIdWithoutToken("/register");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0][0])).toContain("_id");
    expect(String(warn.mock.calls[0][0])).toContain("_sub_token");
  });
});
