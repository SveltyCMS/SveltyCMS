/**
 * @file tests/unit/databases/mongo-sanitize-regex.test.ts
 * @description Regex ReDoS guard and aggregation sanitizer tests for
 * `src/utils/security/mongo-sanitize.ts`.
 *
 * ### Features:
 * - nested quantifier / quantified alternation patterns rejected (REGEX_UNSAFE)
 * - internal escaped patterns (`$contains`/`$like`) and bounded alternations accepted
 * - aggregation sanitizer blocks $where/$function/$accumulator but allows $expr
 */

import { describe, expect, it } from "vitest";
import {
  isUnsafeRegexPattern,
  sanitizeAggregationPipeline,
  sanitizeMongoQuery,
} from "@src/utils/security/mongo-sanitize";

describe("mongo-sanitize regex backtracking guard", () => {
  it("accepts safe patterns including the adapter's escaped internal shapes", () => {
    expect(isUnsafeRegexPattern("hello")).toBe(false);
    expect(isUnsafeRegexPattern("^a.*b$")).toBe(false);
    expect(isUnsafeRegexPattern("a\\.b\\(c\\)")).toBe(false);
    expect(isUnsafeRegexPattern("^[a-z0-9_]+$")).toBe(false);
    expect(isUnsafeRegexPattern("^(?:foo|bar)$")).toBe(false);
  });

  it("rejects nested quantifiers and quantified alternations", () => {
    expect(isUnsafeRegexPattern("(a+)+")).toBe(true);
    expect(isUnsafeRegexPattern("((ab)*)*")).toBe(true);
    expect(isUnsafeRegexPattern("(a|a)+")).toBe(true);
    expect(isUnsafeRegexPattern("(.+)*$")).toBe(true);
  });

  it("throws REGEX_UNSAFE for string and RegExp values", () => {
    expect(() => sanitizeMongoQuery({ title: { $regex: "(a+)+" } })).toThrow(/backtracking/i);
    expect(() => sanitizeMongoQuery({ title: { $regex: /(a+)+/ } })).toThrow(/backtracking/i);
    expect(() => sanitizeMongoQuery({ title: { $regex: /^a.*b$/ } })).not.toThrow();
  });
});

describe("sanitizeAggregationPipeline", () => {
  it("blocks $where/$function/$accumulator while allowing $expr", () => {
    expect(() => sanitizeAggregationPipeline([{ $match: { $where: "1" } }])).toThrow(
      /forbidden operator/i,
    );
    expect(() => sanitizeAggregationPipeline([{ $match: { $function: {} } }])).toThrow(
      /forbidden operator/i,
    );
    expect(() => sanitizeAggregationPipeline([{ $accumulator: {} }])).toThrow(
      /forbidden operator/i,
    );
    expect(() =>
      sanitizeAggregationPipeline([{ $match: { $expr: { $gt: ["$a", 1] } } }]),
    ).not.toThrow();
  });
});
