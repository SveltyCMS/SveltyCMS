/**
 * @file tests/unit/hooks/file-server-tenant.test.ts
 * @description Tenant access control tests against the real `/files/[...path]` GET handler.
 *
 * Features:
 * - Multi-tenant disabled: file access is allowed regardless of tenant
 * - Multi-tenant enabled: matching tenant allowed, mismatched or missing tenant blocked (403)
 * - `global` tenant bypass is admin-only; `global/` files stay public across tenants
 * - Traversal protection remains a separate guard (ACCESS_DENIED, not TENANT_MISMATCH)
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createMockEvent } from "./hooks-fixtures";

let multiTenantEnabled = false;

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: () => multiTenantEnabled,
  resetMultiTenantCache: () => {},
}));

const getByHash = vi.hoisted(() => vi.fn(async () => ({ success: true, data: null })));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    media: {
      files: {
        getByHash,
      },
    },
  },
}));

import { GET } from "@src/routes/files/[...path]/+server";

const MEDIA_DIR = path.join(os.tmpdir(), `sveltycms-files-tenant-${process.pid}-${Date.now()}`);
const PREVIOUS_MEDIA_FOLDER = process.env.MEDIA_FOLDER;
process.env.MEDIA_FOLDER = MEDIA_DIR;

const HASH_A = "a".repeat(32);
const HASH_B = "b".repeat(32);
const HASH_GLOBAL = "c".repeat(32);
const TENANT_A_PATH = `tenant-a/${HASH_A}/original/file-a.txt`;
const TENANT_B_PATH = `tenant-b/${HASH_B}/original/file-b.txt`;
const GLOBAL_PATH = `global/${HASH_GLOBAL}/original/logo.txt`;
const TRAVERSAL_PATH = `tenant-a/../tenant-b/${HASH_B}/original/file-b.txt`;

function fileEvent(
  relativePath: string,
  options: { tenantId?: string | null; isAdmin?: boolean } = {},
): RequestEvent {
  const isAdmin = options.isAdmin === true;
  const user = isAdmin
    ? { _id: "admin-1", email: "admin@test.local", role: "admin", isAdmin: true }
    : options.tenantId
      ? { _id: "user-1", email: "user@test.local", role: "editor", isAdmin: false }
      : null;
  const event = createMockEvent(`/files/${relativePath}`, {
    method: "GET",
    ...(options.tenantId ? { tenantId: options.tenantId } : {}),
    user,
  });
  (event.params as Record<string, string>).path = relativePath;
  event.locals.tenantId = (options.tenantId ?? undefined) as never;
  event.locals.isAdmin = isAdmin;
  return event;
}

async function readBody(response: Response): Promise<string> {
  return response.text();
}

beforeAll(async () => {
  for (const [relativePath, body] of [
    [TENANT_A_PATH, "tenant-a-body"],
    [TENANT_B_PATH, "tenant-b-body"],
    [GLOBAL_PATH, "global-body"],
  ] as const) {
    const absolute = path.join(MEDIA_DIR, relativePath);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, body);
  }
});

beforeEach(() => {
  multiTenantEnabled = false;
  getByHash.mockClear();
});

afterAll(async () => {
  await rm(MEDIA_DIR, { recursive: true, force: true });
  if (PREVIOUS_MEDIA_FOLDER === undefined) delete process.env.MEDIA_FOLDER;
  else process.env.MEDIA_FOLDER = PREVIOUS_MEDIA_FOLDER;
});

interface TenantCase {
  name: string;
  multiTenant: boolean;
  requestPath: string;
  tenantId?: string | null;
  isAdmin?: boolean;
  expectedStatus: number;
  expectedBody?: string;
  expectedCode?: string;
}

const TENANT_CASES: TenantCase[] = [
  {
    name: "multi-tenant disabled: allows another tenant's file",
    multiTenant: false,
    requestPath: TENANT_A_PATH,
    tenantId: "tenant-b",
    expectedStatus: 200,
    expectedBody: "tenant-a-body",
  },
  {
    name: "multi-tenant disabled: allows access without a tenant context",
    multiTenant: false,
    requestPath: TENANT_A_PATH,
    tenantId: null,
    expectedStatus: 200,
    expectedBody: "tenant-a-body",
  },
  {
    name: "multi-tenant enabled: matching tenant is allowed",
    multiTenant: true,
    requestPath: TENANT_A_PATH,
    tenantId: "tenant-a",
    expectedStatus: 200,
    expectedBody: "tenant-a-body",
  },
  {
    name: "multi-tenant enabled: cross-tenant read is blocked",
    multiTenant: true,
    requestPath: TENANT_A_PATH,
    tenantId: "tenant-b",
    expectedStatus: 403,
    expectedCode: "TENANT_MISMATCH",
  },
  {
    name: "multi-tenant enabled: missing tenant context fails closed",
    multiTenant: true,
    requestPath: TENANT_A_PATH,
    tenantId: null,
    expectedStatus: 403,
    expectedCode: "TENANT_MISMATCH",
  },
  {
    name: "multi-tenant enabled: global-tenant admin reads a tenant file",
    multiTenant: true,
    requestPath: TENANT_A_PATH,
    tenantId: "global",
    isAdmin: true,
    expectedStatus: 200,
    expectedBody: "tenant-a-body",
  },
  {
    name: "multi-tenant enabled: non-admin with tenantId global cannot read a tenant file",
    multiTenant: true,
    requestPath: TENANT_B_PATH,
    tenantId: "global",
    isAdmin: false,
    expectedStatus: 403,
    expectedCode: "TENANT_MISMATCH",
  },
  {
    name: "multi-tenant enabled: global-scoped files are readable across tenants",
    multiTenant: true,
    requestPath: GLOBAL_PATH,
    tenantId: "tenant-b",
    expectedStatus: 200,
    expectedBody: "global-body",
  },
  {
    name: "multi-tenant enabled: traversal is blocked by the path guard, not the tenant gate",
    multiTenant: true,
    requestPath: TRAVERSAL_PATH,
    tenantId: "tenant-a",
    expectedStatus: 403,
    expectedCode: "ACCESS_DENIED",
  },
];

describe("Files route tenant isolation (real handler)", () => {
  it.each(TENANT_CASES)("$name", async (testCase) => {
    multiTenantEnabled = testCase.multiTenant;
    const event = fileEvent(testCase.requestPath, {
      tenantId: testCase.tenantId,
      isAdmin: testCase.isAdmin,
    });

    const response = await GET(event);

    expect(response.status).toBe(testCase.expectedStatus);
    if (testCase.expectedCode) {
      const body = (await response.json()) as { code?: string };
      expect(body.code).toBe(testCase.expectedCode);
    } else {
      expect(await readBody(response)).toBe(testCase.expectedBody);
    }
  });

  it("keeps traversal blocked even when multi-tenant mode is disabled", async () => {
    multiTenantEnabled = false;
    const event = fileEvent(TRAVERSAL_PATH, { tenantId: "tenant-a" });

    const response = await GET(event);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "ACCESS_DENIED" });
  });
});
