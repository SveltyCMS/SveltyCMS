/**
 * @file tests/integration/api/api-namespace-coverage.test.ts
 * @description Executes every HTTP probe in `API_NAMESPACE_COVERAGE` against the
 * integration preview server with exact assertion pinning. Fails when a namespace
 * is unreachable or drifts from its documented status/error envelope.
 *
 * ### Features:
 * - Runs against the real preview server via `safeFetch` (no x-test-secret on
 *   uneuth/admin/editor probes, so the real auth pipeline decides)
 * - One test per canonical namespace/alias so failures name the exact key
 * - Cancels SSE probe bodies instead of buffering a long-lived stream
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, loginAs, safeFetch, testingAction, waitForServer } from "../helpers/server";
import {
  cleanupTestDatabase,
  prepareAuthenticatedContext,
  testFixtures,
} from "../helpers/test-setup";
import {
  API_NAMESPACE_COVERAGE,
  type HttpProbe,
  type ProbeResult,
} from "./api-namespace-coverage.manifest";

const BASE_URL = getApiBaseUrl();
const TEST_API_SECRET = process.env.TEST_API_SECRET || "SVELTYCMS_TEST_SECRET_2026";

let adminCookie = "";
let editorCookie = "";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function executeProbe(probe: HttpProbe): Promise<ProbeResult> {
  const headers: Record<string, string> = probe.headers ? { ...probe.headers } : {};
  if (probe.auth === "admin") headers.Cookie = adminCookie;
  else if (probe.auth === "admin-test-secret") {
    headers.Cookie = adminCookie;
    headers["x-test-secret"] = TEST_API_SECRET;
    if (!headers["x-test-mode"]) headers["x-test-mode"] = "true";
  } else if (probe.auth === "editor") headers.Cookie = editorCookie;
  else if (probe.auth === "test-secret") {
    headers["x-test-secret"] = TEST_API_SECRET;
    if (!headers["x-test-mode"]) headers["x-test-mode"] = "true";
  }
  if (probe.body !== undefined && !headers["Content-Type"] && !headers["content-type"]) {
    headers["Content-Type"] = "application/json";
  }

  const init: RequestInit & { skipTestSecret?: boolean } = {
    method: probe.method,
    headers,
    // Every probe is black-box: auth comes from the explicit Cookie/header above.
    skipTestSecret: true,
  };
  if (probe.body !== undefined) {
    init.body = typeof probe.body === "string" ? probe.body : JSON.stringify(probe.body);
  }

  const response = await safeFetch(`${BASE_URL}${probe.path}`, init);
  const contentType = response.headers.get("content-type") || "";

  if (probe.expect.streaming || contentType.includes("text/event-stream")) {
    await response.body?.cancel().catch(() => undefined);
    return {
      status: response.status,
      headers: response.headers,
      body: {},
      text: "",
      contentType,
    };
  }

  const text = await response.text();
  let body: Record<string, unknown> = {};
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      body = isRecord(parsed) ? parsed : { value: parsed };
    } catch {
      body = {};
    }
  }

  return { status: response.status, headers: response.headers, body, text, contentType };
}

function assertProbe(probe: HttpProbe, result: ProbeResult): void {
  const label = `${probe.name} (status=${result.status}; body=${result.text.slice(0, 400)})`;
  const expected = probe.expect;

  expect(result.status, `${label}: status`).toBe(expected.status);

  if (expected.success !== undefined) {
    expect(result.body.success, `${label}: success`).toBe(expected.success);
  }

  if (expected.code !== undefined) {
    expect(result.body.code, `${label}: error code`).toBe(expected.code);
  }

  if (expected.nestedErrorCode !== undefined) {
    expect(result.body.success, `${label}: error envelope success=false`).toBe(false);
    const error = isRecord(result.body.error) ? result.body.error : {};
    expect(error.code, `${label}: nested error code`).toBe(expected.nestedErrorCode);
  }

  if (expected.message !== undefined) {
    const message = typeof result.body.message === "string" ? result.body.message : "";
    if (expected.message instanceof RegExp) {
      expect(message, `${label}: error message`).toMatch(expected.message);
    } else {
      expect(message, `${label}: error message`).toBe(expected.message);
    }
  }

  if (expected.hasKeys) {
    for (const key of expected.hasKeys) {
      expect(
        Object.prototype.hasOwnProperty.call(result.body, key),
        `${label}: missing body.${key}`,
      ).toBe(true);
    }
  }

  if (expected.dataIsArray) {
    expect(Array.isArray(result.body.data), `${label}: data must be an array`).toBe(true);
  }

  if (expected.dataIsObject) {
    expect(isRecord(result.body.data), `${label}: data must be an object`).toBe(true);
  }

  if (expected.dataKeys) {
    const data = isRecord(result.body.data) ? result.body.data : {};
    for (const key of expected.dataKeys) {
      expect(Object.prototype.hasOwnProperty.call(data, key), `${label}: missing data.${key}`).toBe(
        true,
      );
    }
  }

  if (expected.textIncludes) {
    for (const fragment of expected.textIncludes) {
      expect(result.text, `${label}: response text`).toContain(fragment);
    }
  }

  if (expected.contentTypeIncludes) {
    expect(result.contentType, `${label}: content-type`).toContain(expected.contentTypeIncludes);
  }

  if (expected.check) {
    expected.check(result);
  }
}

beforeAll(async () => {
  await waitForServer();
  adminCookie = await prepareAuthenticatedContext();

  // Seed the editor principal through the testing API (never a UI journey).
  await testingAction("seed", {
    email: testFixtures.editorUser.email,
    password: testFixtures.editorUser.password,
    username: testFixtures.editorUser.username,
    role: testFixtures.editorUser.role,
  });

  const editorLogin = await loginAs(
    testFixtures.editorUser.email,
    testFixtures.editorUser.password,
  );
  expect(editorLogin.status, "editor login status").toBe(200);
  expect(editorLogin.cookie, "editor session cookie").not.toBe("");
  editorCookie = editorLogin.cookie;
}, 180_000);

afterAll(async () => {
  await cleanupTestDatabase();
});

describe("API namespace coverage (every API_ROUTE_TABLE key + alias)", () => {
  for (const [namespace, coverage] of Object.entries(API_NAMESPACE_COVERAGE)) {
    it(`/api/${namespace} satisfies ${coverage.probes.length} pinned HTTP probe(s)`, async () => {
      for (const probe of coverage.probes) {
        const result = await executeProbe(probe);
        assertProbe(probe, result);
      }
    }, 120_000);
  }
});
