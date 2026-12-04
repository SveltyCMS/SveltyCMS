/**
 * @file tests/unit/media/media-concurrency.test.ts
 * @description Unit tests for the bounded media worker concurrency helper.
 */

import { describe, it, expect } from "vitest";
import {
  MAX_MEDIA_CONCURRENCY,
  resolveMediaConcurrency,
} from "../../../src/utils/media/media-concurrency";

describe("media-concurrency — resolveMediaConcurrency", () => {
  it.each([undefined, null, Number.NaN, 0, -3, Number.POSITIVE_INFINITY, "", "abc"])(
    "falls back to the caller default for %s",
    (configured) => {
      expect(resolveMediaConcurrency(configured, 4)).toBe(4);
    },
  );

  it("keeps a valid configured value", () => {
    expect(resolveMediaConcurrency(4, 2)).toBe(4);
  });

  it("caps an oversized configured value at the hard ceiling", () => {
    expect(resolveMediaConcurrency(100, 4)).toBe(MAX_MEDIA_CONCURRENCY);
    expect(MAX_MEDIA_CONCURRENCY).toBe(8);
  });

  it("floors fractional values", () => {
    expect(resolveMediaConcurrency(8.9, 4)).toBe(8);
  });

  it("uses the fallback when flooring a sub-1 fraction would yield zero", () => {
    expect(resolveMediaConcurrency(0.5, 2)).toBe(2);
  });

  it("never returns fewer than one worker", () => {
    expect(resolveMediaConcurrency(0, 0)).toBe(1);
  });
});
