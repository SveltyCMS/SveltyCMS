/**
 * @file tests/integration/api/config-admin-surface.test.ts
 * @description Matrix coverage for remaining config/ops HTTP namespaces that were
 * E2E+unit only: trash, system-jobs (queue), workflows, config sync status,
 * widgets (extensions), logs (monitor-adjacent).
 *
 * Pattern per endpoint (exact statuses pinned against the harness):
 * - unauth GET → 401 UNAUTHORIZED
 * - admin GET → 200 (happy list/status)
 * - editor → 200 only where the role holds the read capability (workflows →
 *   collections:read), otherwise 403 FORBIDDEN
 *
 * Mutations that are remotes-only (redirects, queue.remote) stay out of this matrix;
 * their gates are unit-tested at page.server / remote requireAdmin.
 */

import { beforeAll, describe, expect, it } from "vitest";
import { waitForServer } from "../helpers/server";
import { prepareAuthenticatedContext, testFixtures } from "../helpers/test-setup";
import { authGet, authJson, ensureEditorUser, loginAs } from "../helpers/config-http";
import {
  expectErrorResult,
  expectRecordArrayField,
  isJsonRecord,
  type JsonRecord,
} from "../helpers/negative-assertions";

const AUTH_REQUIRED = {
  status: 401,
  code: "UNAUTHORIZED",
  message: "Authentication required",
} as const;

const EDITOR_FORBIDDEN = {
  status: 403,
  code: "FORBIDDEN",
  message: /^Forbidden: Role editor denied for /,
} as const;

type SurfaceEndpoint = {
  name: string;
  path: string;
  editorStatus: 200 | 403;
  assertAdminBody: (body: JsonRecord, label: string) => void;
};

const assertListEnvelope = (body: JsonRecord, label: string): void => {
  expect(body.success, `${label}: success must be true`).toBe(true);
  expectRecordArrayField(body, "data", label);
};

/**
 * Headless config/ops surfaces still missing dedicated CRUD suites.
 * Keep paths aligned with *-api.ts clients and ENDPOINT_PERMISSIONS.
 */
const SURFACE: SurfaceEndpoint[] = [
  {
    name: "trash list",
    path: "/api/trash",
    editorStatus: 403,
    assertAdminBody: assertListEnvelope,
  },
  {
    name: "system-jobs (queue)",
    path: "/api/system-jobs",
    editorStatus: 403,
    assertAdminBody: assertListEnvelope,
  },
  {
    name: "workflows",
    path: "/api/workflows?collectionId=test",
    editorStatus: 200,
    assertAdminBody: (body, label) => {
      expect(body.success, `${label}: success must be true`).toBe(true);
    },
  },
  {
    name: "config sync status",
    path: "/api/config/status",
    editorStatus: 403,
    assertAdminBody: (body, label) => {
      expect(
        body.status === "in_sync" || body.status === "changes_detected",
        `${label}: unexpected status payload ${JSON.stringify(body).slice(0, 200)}`,
      ).toBe(true);
    },
  },
  {
    name: "widgets list (extensions)",
    path: "/api/widgets/list",
    editorStatus: 403,
    assertAdminBody: (body, label) => {
      expect(body.success, `${label}: success must be true`).toBe(true);
      expect(isJsonRecord(body.data), `${label}: data must be an object`).toBe(true);
    },
  },
  {
    name: "logs (monitor)",
    path: "/api/logs/audit",
    editorStatus: 403,
    assertAdminBody: assertListEnvelope,
  },
];

describe("Config admin HTTP surface (remaining E2E-only namespaces)", () => {
  let adminCookie: string;
  let editorCookie: string;

  beforeAll(async () => {
    await waitForServer();
    adminCookie = await prepareAuthenticatedContext();
    await ensureEditorUser(adminCookie);
    const editor = await loginAs(testFixtures.editorUser.email, testFixtures.editorUser.password);
    expect(editor.status).toBe(200);
    editorCookie = editor.cookie;
  }, 120_000);

  for (const ep of SURFACE) {
    describe(ep.name, () => {
      it(`unauth GET ${ep.path} → 401 UNAUTHORIZED`, async () => {
        const result = await authGet(ep.path);
        expectErrorResult(result, AUTH_REQUIRED, `unauth GET ${ep.path}`);
      });

      it(`admin GET ${ep.path} → 200`, async () => {
        const { status, body } = await authGet(ep.path, adminCookie);
        expect(status, `${ep.path} admin status body=${JSON.stringify(body)?.slice(0, 120)}`).toBe(
          200,
        );
        const record = isJsonRecord(body) ? body : {};
        expect(record.type, `${ep.path} must not be a soft login redirect`).not.toBe("redirect");
        ep.assertAdminBody(record, `admin GET ${ep.path}`);
      });

      it(`editor GET ${ep.path} → ${ep.editorStatus}`, async () => {
        const result = await authGet(ep.path, editorCookie);
        if (ep.editorStatus === 403) {
          expectErrorResult(result, EDITOR_FORBIDDEN, `editor GET ${ep.path}`);
          return;
        }
        expect(result.status, `editor GET ${ep.path}`).toBe(200);
        const record = isJsonRecord(result.body) ? result.body : {};
        expect(record.success, `editor GET ${ep.path}: success must be true`).toBe(true);
      });
    });
  }

  describe("mutation deny (unauth)", () => {
    it("POST /api/config/plan without auth → 401 UNAUTHORIZED", async () => {
      const result = await authJson("POST", "/api/config/plan", undefined, { mode: "merge" });
      expectErrorResult(result, AUTH_REQUIRED, "unauth POST /api/config/plan");
    });

    it("POST /api/trash/restore without auth → 401 UNAUTHORIZED", async () => {
      const result = await authJson("POST", "/api/trash/restore", undefined, {
        collectionId: "x",
        entryId: "y",
      });
      expectErrorResult(result, AUTH_REQUIRED, "unauth POST /api/trash/restore");
    });

    it("POST /api/workflows without auth → 401 UNAUTHORIZED", async () => {
      const result = await authJson("POST", "/api/workflows", undefined, {
        collectionId: "posts",
        states: [],
      });
      expectErrorResult(result, AUTH_REQUIRED, "unauth POST /api/workflows");
    });

    it("POST /api/widgets/status without auth → 401 UNAUTHORIZED", async () => {
      const result = await authJson("POST", "/api/widgets/status", undefined, {
        name: "input",
        active: true,
      });
      expectErrorResult(result, AUTH_REQUIRED, "unauth POST /api/widgets/status");
    });
  });

  describe("admin mutation smoke (non-destructive)", () => {
    it("POST /api/config/plan as admin returns 200 plan envelope", async () => {
      const { status, body } = await authJson("POST", "/api/config/plan", adminCookie, {
        mode: "merge",
      });
      expect(
        status,
        `admin POST /api/config/plan body=${JSON.stringify(body)?.slice(0, 200)}`,
      ).toBe(200);
      const record = isJsonRecord(body) ? body : {};
      expect(record.success, "admin config plan success").toBe(true);
      expect(isJsonRecord(record.data), "admin config plan data must be an object").toBe(true);
      const data = isJsonRecord(record.data) ? record.data : {};
      expect(typeof data.planId, "admin config plan must include planId").toBe("string");
    });
  });
});
