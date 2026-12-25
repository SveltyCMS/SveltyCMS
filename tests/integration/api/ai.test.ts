/**
 * @file tests/integration/api/ai.test.ts
 * @description Black-box integration tests for AI and AI Builder API routes
 * (`/api/ai/*` and `/api/ai-builder/*`).
 *
 * Features:
 * - Unauthenticated rejection (401 UNAUTHORIZED) without x-test-secret
 * - Editor RBAC verification: denied on /api/ai-builder/* (403), admitted past
 *   `ai:use` on /api/ai/enrich to reach Valibot validation (400 VALIDATION_FAILED)
 * - Admin chat reset (200, success: true)
 * - Admin AI builder input validation (400 BAD_REQUEST) and unknown action (404 NOT_FOUND)
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getApiBaseUrl, loginAs, safeFetch, testingAction, waitForServer } from "../helpers/server";
import { cleanupTestDatabase, prepareAuthenticatedContext } from "../helpers/test-setup";
import { expectErrorEnvelope, expectExactStatus } from "../helpers/negative-assertions";

const API_BASE_URL = getApiBaseUrl();
const EDITOR_EMAIL = `ai-integration-editor-${Date.now()}@example.com`;
const EDITOR_PASSWORD = "EditorPass456!";

function postAi(path: string, body: unknown, cookie?: string): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Origin: API_BASE_URL,
  };
  if (cookie) headers.Cookie = cookie;
  return safeFetch(`${API_BASE_URL}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    skipTestSecret: true,
  });
}

afterAll(async () => {
  await cleanupTestDatabase();
});

describe("AI & AI Builder API Integration", () => {
  let adminCookie: string;
  let editorCookie: string;

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();

    await testingAction("seed", {
      email: EDITOR_EMAIL,
      password: EDITOR_PASSWORD,
      username: "ai-integration-editor",
      role: "editor",
    });

    const editorLogin = await loginAs(EDITOR_EMAIL, EDITOR_PASSWORD);
    expect(editorLogin.status, "fixture: editor login").toBe(200);
    expect(editorLogin.cookie, "fixture: editor session cookie").toMatch(/auth_sessions/i);
    editorCookie = editorLogin.cookie;
  });

  describe("Authentication (unauthenticated, no x-test-secret)", () => {
    it("rejects unauthenticated POST /api/ai/enrich with 401 UNAUTHORIZED", async () => {
      const response = await postAi("/api/ai/enrich", {
        text: "Hello world",
        action: "summarize",
      });
      await expectErrorEnvelope(
        response,
        { status: 401, code: "UNAUTHORIZED", message: "Authentication required" },
        "unauth POST /api/ai/enrich",
      );
    });

    it("rejects unauthenticated POST /api/ai/chat/reset with 401 UNAUTHORIZED", async () => {
      const response = await postAi("/api/ai/chat/reset", {});
      await expectErrorEnvelope(
        response,
        { status: 401, code: "UNAUTHORIZED", message: "Authentication required" },
        "unauth POST /api/ai/chat/reset",
      );
    });

    it("rejects unauthenticated POST /api/ai-builder/design-collection with 401 UNAUTHORIZED", async () => {
      const response = await postAi("/api/ai-builder/design-collection", {
        prompt: "Create a blog collection",
      });
      await expectErrorEnvelope(
        response,
        { status: 401, code: "UNAUTHORIZED", message: "Authentication required" },
        "unauth POST /api/ai-builder/design-collection",
      );
    });
  });

  describe("Editor RBAC (real cookie, no x-test-secret)", () => {
    it("denies editor access to POST /api/ai-builder/design-collection with 403", async () => {
      const response = await postAi(
        "/api/ai-builder/design-collection",
        { prompt: "Create a blog collection" },
        editorCookie,
      );
      expect(response.status).toBe(403);
      const body = (await response.json()) as { success?: boolean };
      expect(body.success).toBe(false);
    });

    it("allows editor past ai:use and rejects empty text on POST /api/ai/enrich with 400 VALIDATION_FAILED", async () => {
      const response = await postAi(
        "/api/ai/enrich",
        { text: "", action: "summarize" },
        editorCookie,
      );
      await expectErrorEnvelope(
        response,
        { status: 400, code: "VALIDATION_FAILED", message: "Invalid enrichment payload" },
        "editor POST /api/ai/enrich (empty text)",
      );
    });

    it("allows editor past ai:use and rejects invalid action on POST /api/ai/enrich with 400 VALIDATION_FAILED", async () => {
      const response = await postAi(
        "/api/ai/enrich",
        { text: "hello", action: "invalid" },
        editorCookie,
      );
      await expectErrorEnvelope(
        response,
        { status: 400, code: "VALIDATION_FAILED", message: "Invalid enrichment payload" },
        "editor POST /api/ai/enrich (invalid action)",
      );
    });
  });

  describe("Admin operations (real cookie, no x-test-secret)", () => {
    it("resets caller chat memory via POST /api/ai/chat/reset with 200", async () => {
      const response = await postAi("/api/ai/chat/reset", {}, adminCookie);
      const body = await expectExactStatus(response, 200, "admin POST /api/ai/chat/reset");
      expect(body.success).toBe(true);
    });

    it("rejects missing prompt on POST /api/ai-builder/design-collection with 400 BAD_REQUEST", async () => {
      const response = await postAi("/api/ai-builder/design-collection", {}, adminCookie);
      await expectErrorEnvelope(
        response,
        { status: 400, code: "BAD_REQUEST", message: "prompt is required" },
        "admin POST /api/ai-builder/design-collection (missing prompt)",
      );
    });

    it("returns 404 NOT_FOUND for unknown AI builder action", async () => {
      const response = await postAi("/api/ai-builder/unknown", { prompt: "x" }, adminCookie);
      await expectErrorEnvelope(
        response,
        { status: 404, code: "NOT_FOUND", message: "Unknown AI builder action" },
        "admin POST /api/ai-builder/unknown",
      );
    });
  });
});
