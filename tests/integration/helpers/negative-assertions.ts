/**
 * @file tests/integration/helpers/negative-assertions.ts
 * @description Exact HTTP status and JSON envelope assertions for negative security tests.
 *
 * Replaces loose `expect([401, 403, 404]).toContain(res.status)` checks that could
 * pass because a route or collection was missing. Every helper parses the response
 * body once and includes it in the failure message so a wrong status is diagnosable
 * without a rerun.
 *
 * ### Features:
 * - Exact status pinning with body-aware diagnostics
 * - Error-envelope validation (`success: false` + exact `code`/`message`)
 * - Typed record-array extraction for list payloads
 */

import { expect } from "vitest";

export type JsonRecord = Record<string, unknown>;

export interface ExpectedApiError {
  status: number;
  code: string;
  message?: string | RegExp;
}

export function isJsonRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function readJsonBody(res: Response): Promise<JsonRecord> {
  const text = await res.text();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isJsonRecord(parsed) ? parsed : { data: parsed };
  } catch {
    return { raw: text };
  }
}

/**
 * Assert an exact HTTP status and return the parsed JSON body.
 * The failure message carries the status and the first 400 chars of the body.
 */
export async function expectExactStatus(
  res: Response,
  expectedStatus: number,
  label: string,
): Promise<JsonRecord> {
  const body = await readJsonBody(res);
  expect(
    res.status,
    `${label}: expected HTTP ${expectedStatus}, got ${res.status}; body=${JSON.stringify(body).slice(0, 400)}`,
  ).toBe(expectedStatus);
  return body;
}

export interface StatusBodyResult {
  status: number;
  body: unknown;
}

function assertErrorPayload(
  body: JsonRecord,
  expected: ExpectedApiError,
  label: string,
): JsonRecord {
  expect(
    body.success,
    `${label}: error envelope must set success=false; body=${JSON.stringify(body).slice(0, 400)}`,
  ).toBe(false);
  expect(body.code, `${label}: error code; body=${JSON.stringify(body).slice(0, 400)}`).toBe(
    expected.code,
  );
  if (expected.message !== undefined) {
    const message = typeof body.message === "string" ? body.message : "";
    if (expected.message instanceof RegExp) {
      expect(message, `${label}: error message`).toMatch(expected.message);
    } else {
      expect(message, `${label}: error message`).toBe(expected.message);
    }
  }
  return body;
}

/**
 * Assert the canonical API error envelope: exact status, `success: false`, exact
 * `code`, and (when supplied) the exact message or pattern.
 */
export async function expectErrorEnvelope(
  res: Response,
  expected: ExpectedApiError,
  label: string,
): Promise<JsonRecord> {
  const body = await expectExactStatus(res, expected.status, label);
  return assertErrorPayload(body, expected, label);
}

/** Same error-envelope assertions for `{ status, body }` helpers (authGet/authJson). */
export function expectErrorResult(
  result: StatusBodyResult,
  expected: ExpectedApiError,
  label: string,
): JsonRecord {
  const body = isJsonRecord(result.body) ? result.body : {};
  expect(
    result.status,
    `${label}: expected HTTP ${expected.status}, got ${result.status}; body=${JSON.stringify(body).slice(0, 400)}`,
  ).toBe(expected.status);
  return assertErrorPayload(body, expected, label);
}

/** Assert an array field whose entries are JSON objects and return the records. */
export function expectRecordArrayField(
  body: JsonRecord,
  field: string,
  label: string,
): JsonRecord[] {
  const value = body[field];
  expect(
    Array.isArray(value),
    `${label}: "${field}" must be an array; body=${JSON.stringify(body).slice(0, 300)}`,
  ).toBe(true);
  const records: JsonRecord[] = [];
  if (!Array.isArray(value)) return records;
  for (const item of value) {
    expect(isJsonRecord(item), `${label}: "${field}" entries must be objects`).toBe(true);
    if (isJsonRecord(item)) records.push(item);
  }
  return records;
}

/** Assert a string field on a JSON record and return it. */
export function expectStringField(record: JsonRecord, field: string, label: string): string {
  const value = record[field];
  expect(
    typeof value,
    `${label}: "${field}" must be a string; record=${JSON.stringify(record).slice(0, 300)}`,
  ).toBe("string");
  return typeof value === "string" ? value : "";
}
