/**
 * @file src/utils/security/mongo-sanitize.ts
 * @description MongoDB query sanitizer that blocks dangerous operators to prevent NoSQL injection.
 *
 * Blocks operators that can execute arbitrary code or enable injection attacks:
 * - $where — allows arbitrary JavaScript execution
 * - $function — allows JavaScript function definitions in aggregation pipelines
 * - $expr — allows aggregation expressions that can bypass standard query logic
 * - $regex — allowed but validated to reject catastrophic-backtracking (ReDoS) patterns
 *
 * Trusted internal regex path: the adapter builds regexes through `new RegExp()` from
 * `escapeRegExp()`-escaped user input (`$contains`, `$ieq`, `$like`, …). Those patterns
 * contain only escaped literals and bounded wildcards, so the backtracking heuristic
 * accepts them; user-supplied `$regex` strings/RegExp objects are walked by the same
 * guard and rejected when nested quantifiers or quantified alternations are detected.
 *
 * This utility recursively sanitizes all levels of nested MongoDB queries,
 * including arrays, $or/$and/$nor conditions, and deeply nested objects.
 *
 * ### Performance
 * - Dotted key paths are built lazily: only when descending into an object
 *   (or reporting a violation). Primitive leaves and primitive array items
 *   never pay for a template-string allocation, and primitives skip the
 *   recursive call entirely (they are returned unchanged by contract).
 */

import { AppError, type AppErrorCode } from "@utils/error-handling";
import { logger } from "@utils/logger";

/** Operators that are unconditionally blocked in all MongoDB queries. */
const BLOCKED_OPERATORS = new Set(["$where", "$function", "$expr", "$accumulator"]);

/**
 * Aggregation pipelines legitimately use `$expr` (in `$match`/expressions); the
 * server-side JavaScript operators and collection-writing stages (`$out`/`$merge`)
 * stay forbidden so pipelines cannot overwrite arbitrary collections across tenants.
 */
const AGGREGATION_BLOCKED_OPERATORS = new Set([
  "$where",
  "$function",
  "$accumulator",
  "$out",
  "$merge",
]);

/** Maximum allowed length for $regex patterns to prevent ReDoS. */
const MAX_REGEX_LENGTH = 500;

interface QuantifierInfo {
  unbounded: boolean;
  length: number;
}

interface GroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
}

function readQuantifier(pattern: string, index: number): QuantifierInfo | null {
  const ch = pattern[index];
  if (ch === "*" || ch === "+") return { unbounded: true, length: 1 };
  if (ch === "?") return { unbounded: false, length: 1 };
  if (ch === "{") {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index));
    if (match) {
      const hasRange = match[2] !== undefined;
      return { unbounded: hasRange && match[2] === "", length: match[0].length };
    }
  }
  return null;
}

/**
 * Conservative catastrophic-backtracking detector for `$regex` patterns.
 *
 * Rejects nested quantifiers such as `(a+)+` / `((ab)*)*` and unbounded
 * quantification of alternation groups such as `(a|a)+`. Escaped literals and
 * character classes are skipped, so the adapter's escaped internal patterns
 * (e.g. `a\.b`, `^a.*b$`) are accepted.
 */
export function isUnsafeRegexPattern(pattern: string): boolean {
  const stack: GroupFrame[] = [{ hasQuantifier: false, hasAlternation: false }];
  let inCharClass = false;
  let justOpenedGroup = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    if (ch === "\\") {
      i++; // skip escaped character
      justOpenedGroup = false;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      justOpenedGroup = false;
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      justOpenedGroup = false;
      continue;
    }

    if (justOpenedGroup) {
      justOpenedGroup = false;
      if (ch === "?") {
        // Non-capturing/lookaround group prefix (`?:`, `?=`, `?!`, `?<=`, `?<!`, `?<name>`).
        i++;
        continue;
      }
    }

    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      justOpenedGroup = true;
      continue;
    }

    if (ch === ")") {
      const frame =
        stack.length > 1 ? stack.pop()! : { hasQuantifier: false, hasAlternation: false };
      const quantifier = readQuantifier(pattern, i + 1);
      if (quantifier) {
        if (quantifier.unbounded && (frame.hasQuantifier || frame.hasAlternation)) {
          return true;
        }
        // The whole quantified group is itself a quantifier for the parent frame.
        stack[stack.length - 1].hasQuantifier = true;
        i += quantifier.length - 1;
        // Skip a lazy marker (`*?`, `+?`, `{n,}?`).
        if (pattern[i + 1] === "?") i++;
      }
      justOpenedGroup = false;
      continue;
    }

    if (ch === "|") {
      stack[stack.length - 1].hasAlternation = true;
      justOpenedGroup = false;
      continue;
    }

    const quantifier = readQuantifier(pattern, i);
    if (quantifier) {
      const current = stack[stack.length - 1];
      current.hasQuantifier = true;
      i += quantifier.length - 1;
      // Skip a lazy marker (`*?`, `+?`, `{n,}?`).
      if (pattern[i + 1] === "?") i++;
      continue;
    }

    justOpenedGroup = false;
  }

  return false;
}

function rejectMongoQuery(message: string, code: AppErrorCode): never {
  throw new AppError(message, 400, code);
}

function validateRegexValue(value: unknown, path: string): void {
  if (value === null || value === undefined) return;
  const pattern = typeof value === "string" ? value : value instanceof RegExp ? value.source : null;
  if (pattern === null) return;

  if (pattern.length > MAX_REGEX_LENGTH) {
    rejectMongoQuery(
      `Regex pattern too long (${pattern.length} > ${MAX_REGEX_LENGTH})`,
      "REGEX_TOO_LONG",
    );
  }

  if (isUnsafeRegexPattern(pattern)) {
    logger.error(`[MongoSanitize] Rejected unsafe regex pattern at ${path}`);
    rejectMongoQuery(
      `Regex pattern rejected as potentially catastrophic backtracking at ${path}`,
      "REGEX_UNSAFE",
    );
  }
}

/**
 * Recursively sanitizes a MongoDB query object, stripping blocked operators.
 * Throws AppError(400) on detection of dangerous operators for defense-in-depth.
 *
 * @param obj — The query object to sanitize (mutated in-place for performance)
 * @param path — The current key path (for error messages)
 * @returns The sanitized object
 */
export function sanitizeMongoQuery<T>(obj: T, path: string = "$"): T {
  return sanitizeWithBlockedOperators(obj, path, BLOCKED_OPERATORS);
}

/**
 * Sanitizes an aggregation pipeline: `$expr` is allowed (a normal aggregation
 * expression), while `$where`, `$function` and `$accumulator` remain blocked.
 * Mutates the provided (already deep-cloned) pipeline in place.
 */
export function sanitizeAggregationPipeline<T>(pipeline: T): T {
  return sanitizeWithBlockedOperators(pipeline, "$pipeline", AGGREGATION_BLOCKED_OPERATORS);
}

function sanitizeWithBlockedOperators<T>(
  obj: T,
  path: string,
  blockedOperators: ReadonlySet<string>,
): T {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== "object") return obj;
  // RegExp instances are leaves (validated through their parent `$regex` key).
  if (obj instanceof RegExp) return obj;

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      // Primitives (and null/undefined) are returned unchanged, so only
      // object/array items need the recursive walk — or its path string.
      const item = obj[i];
      if (item !== null && typeof item === "object") {
        obj[i] = sanitizeWithBlockedOperators(item, `${path}[${i}]`, blockedOperators);
      }
    }
    return obj;
  }

  const record = obj as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (blockedOperators.has(key)) {
      // Cold path: the dotted path is only materialized for the violation.
      const currentPath = `${path}.${key}`;
      logger.error(`[MongoSanitize] Blocked dangerous operator: ${key} at ${currentPath}`);
      rejectMongoQuery(`Query contains forbidden operator: ${key}`, "NOSQL_INJECTION_BLOCKED");
    }

    if (key === "$regex") {
      validateRegexValue(record[key], `${path}.${key}`);
    }

    // Recursively sanitize nested objects — the child path string is only
    // built when a descent actually happens, so clean leaf values stay free.
    const nested = record[key];
    if (nested !== null && typeof nested === "object" && !(nested instanceof RegExp)) {
      record[key] = sanitizeWithBlockedOperators(nested, `${path}.${key}`, blockedOperators);
    }
  }

  return obj;
}
