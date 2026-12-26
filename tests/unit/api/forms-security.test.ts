/**
 * @file tests/unit/api/forms-security.test.ts
 * @description Security regressions for the public forms endpoint and the CRUD
 * tenant guard's body-supplied tenantId handling.
 *
 * Covers:
 * - fail-closed collection resolution (`formEnabled` opt-in, generic 404)
 * - key allowlisting + server-forced `status: "pending"`
 * - `collections:read` enforcement on GET
 * - cross-tenant body `tenantId` rejection under MULTI_TENANT
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import type { ICrudAdapter } from "@src/databases/db-interface";
import { AppError } from "@utils/error-handling";
import { handleFormsRoutes } from "@src/routes/api/[...path]/handlers/forms";
import { createMockRequestEvent } from "../utils/mock-event";
import {
  createTenantGuardedCrud,
  enforceDataTenantIdSync,
  resetGuardCache,
} from "@src/databases/crud-tenant-guard";
import { resetSafeQueryCache } from "@src/utils/security/safe-query";
import { RateLimiter } from "@utils/rate-limit/rate-limiter";

vi.mock("@src/databases/config-state", () => ({
  getPrivateEnv: () => (globalThis as { __privateEnv?: unknown }).__privateEnv,
  setPrivateEnv: (env: unknown) => {
    (globalThis as { __privateEnv?: unknown }).__privateEnv = env;
  },
  loadPrivateConfig: () => Promise.resolve((globalThis as { __privateEnv?: unknown }).__privateEnv),
  clearPrivateConfigCache: () => {},
}));

const TEST_TENANT = "tenant-a" as DatabaseId;

const FORM_SCHEMA = {
  _id: "contact",
  name: "contact",
  formEnabled: true,
  fields: [
    { db_fieldName: "name", name: "name", type: "string", required: true },
    { db_fieldName: "email", name: "email", type: "string", required: true },
    { db_fieldName: "message", name: "message", type: "string" },
    { db_fieldName: "age", name: "age", type: "number" },
  ],
};

function createEvent(method: string, body?: unknown) {
  return createMockRequestEvent({
    method,
    url: "http://localhost:5173/api/forms/contact",
    body,
    headers: { "user-agent": "vitest" },
    clientAddress: "192.168.1.50",
    user: null,
    tenantId: null,
    bypass: false,
  });
}

function createMockCms(schema: unknown = FORM_SCHEMA) {
  return {
    collections: {
      getSchema: vi.fn().mockResolvedValue(schema),
      find: vi.fn().mockResolvedValue({ success: true, data: [] }),
      create: vi.fn().mockResolvedValue({ success: true, data: { _id: "sub_1" } }),
    },
  } as unknown as LocalCMS & {
    collections: {
      getSchema: ReturnType<typeof vi.fn>;
      find: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
    };
  };
}

describe("POST /api/forms/:collection", () => {
  beforeEach(() => {
    (globalThis as { __privateEnv?: unknown }).__privateEnv = { MULTI_TENANT: false };
    resetGuardCache();
    resetSafeQueryCache();
  });

  it("rejects a collection that has not opted in with formEnabled", async () => {
    const cms = createMockCms({ ...FORM_SCHEMA, formEnabled: false });
    const event = createEvent("POST", { name: "Jane", email: "jane@example.com" });

    await expect(
      handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]),
    ).rejects.toMatchObject({ status: 404 });
    expect(cms.collections.create).not.toHaveBeenCalled();
  });

  it("rejects system tables and unknown collections with the same 404", async () => {
    const cms = createMockCms();
    cms.collections.getSchema.mockRejectedValue(
      new AppError("Collection not found", 404, "COLLECTION_NOT_FOUND"),
    );
    const event = createEvent("POST", {
      email: "attacker@example.com",
      password: "pwn",
      role: "admin",
      isAdmin: true,
    });

    await expect(
      handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "auth_users"]),
    ).rejects.toMatchObject({ status: 404 });
    expect(cms.collections.create).not.toHaveBeenCalled();
  });

  it("accepts declared fields only and forces a pending status", async () => {
    const cms = createMockCms();
    const event = createEvent("POST", {
      name: "Jane Doe",
      email: "jane@example.com",
      message: "Hello",
      age: "42",
      // Privileged / managed keys must never reach persistence.
      _id: "injected-id",
      tenantId: "tenant-b",
      role: "admin",
      isAdmin: true,
      permissions: ["*"],
      status: "published",
      blocked: false,
      password: "plaintext",
      passwordHash: "hash",
      emailVerified: true,
      isRegistered: true,
      mfaRequired: false,
      createdAt: "2000-01-01T00:00:00.000Z",
      updatedAt: "2000-01-01T00:00:00.000Z",
      isDeleted: false,
      _formInjected: "x",
      undeclaredColumn: "drop me",
    });

    const res = await handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]);
    expect(res.status).toBe(201);

    expect(cms.collections.create).toHaveBeenCalledTimes(1);
    const [collection, payload, options] = cms.collections.create.mock.calls[0];
    expect(collection).toBe("contact");
    expect(options).toEqual({ tenantId: TEST_TENANT, system: true });

    expect(payload.status).toBe("draft");
    expect(payload._formStatus).toBe("pending");
    expect(payload.name).toBe("Jane Doe");
    expect(payload.email).toBe("jane@example.com");
    expect(payload.age).toBe(42);
    expect(payload._formSubmittedAt).toBeDefined();

    for (const key of [
      "_id",
      "tenantId",
      "role",
      "isAdmin",
      "permissions",
      "blocked",
      "password",
      "passwordHash",
      "emailVerified",
      "isRegistered",
      "mfaRequired",
      "createdAt",
      "updatedAt",
      "isDeleted",
      "_formInjected",
      "undeclaredColumn",
    ]) {
      expect(payload).not.toHaveProperty(key);
    }
  });

  it("rejects a submission missing a required field", async () => {
    const cms = createMockCms();
    const event = createEvent("POST", { name: "Jane Doe" });

    await expect(
      handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]),
    ).rejects.toMatchObject({ status: 400 });
    expect(cms.collections.create).not.toHaveBeenCalled();
  });

  it("rejects when rate limit is exceeded in production mode", async () => {
    const originalTestMode = process.env.TEST_MODE;
    const isLimitedSpy = vi.spyOn(RateLimiter.prototype, "isLimited").mockResolvedValueOnce(true);

    try {
      delete process.env.TEST_MODE;
      const cms = createMockCms();
      const event = createEvent("POST", { name: "Jane", email: "jane@example.com" });

      await expect(
        handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]),
      ).rejects.toMatchObject({ status: 429 });
    } finally {
      process.env.TEST_MODE = originalTestMode;
      isLimitedSpy.mockRestore();
    }
  });
});

describe("GET /api/forms/:collection", () => {
  beforeEach(() => {
    (globalThis as { __privateEnv?: unknown }).__privateEnv = { MULTI_TENANT: false };
    resetGuardCache();
    resetSafeQueryCache();
  });

  /** Role row shape the publication policy reads (a draft grant lives on the role). */
  const GUEST_ROLE = { _id: "guest", name: "guest", permissions: ["collections:read"] };
  const EDITOR_ROLE = {
    _id: "editor",
    name: "editor",
    permissions: ["collections:read", "collections:read_drafts", "content:read_drafts"],
  };

  function readerEvent(userId: string, role: string, permissions: string[], roles: unknown[]) {
    const event = createEvent("GET");
    event.locals.user = {
      _id: userId,
      email: `${userId}@example.com`,
      role,
      permissions,
    } as unknown as typeof event.locals.user;
    event.locals.roles = roles as typeof event.locals.roles;
    event.locals.isAdmin = false;
    return event;
  }

  it("rejects an authenticated user without collections:read", async () => {
    const cms = createMockCms();
    const event = readerEvent("user-no-perm", "editor", [], []);

    await expect(
      handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.collections.find).not.toHaveBeenCalled();
  });

  it("denies the matrix for a role the collection matrix does not grant read", async () => {
    const cms = createMockCms({
      ...FORM_SCHEMA,
      permissions: { guest: { view: false, edit: false, write: false } },
    });
    const event = readerEvent("guest-1", "guest", ["collections:read"], [GUEST_ROLE]);

    await expect(
      handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.collections.find).not.toHaveBeenCalled();
  });

  it("does not request system bypass and passes the actor roles to find", async () => {
    const cms = createMockCms();
    const event = readerEvent(
      "editor-1",
      "editor",
      ["collections:read", "collections:read_drafts", "content:read_drafts"],
      [EDITOR_ROLE],
    );

    await handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]);

    expect(cms.collections.find).toHaveBeenCalledTimes(1);
    const [, options] = cms.collections.find.mock.calls[0];
    expect(options.system).toBeUndefined();
    expect(options.roles).toBe(event.locals.roles);
    expect(options.publicationFilter).toBe("all");
  });

  it("clamps invalid, negative, or non-numeric limit/page query params safely", async () => {
    const cms = createMockCms();
    const event = readerEvent(
      "editor-1",
      "editor",
      ["collections:read", "collections:read_drafts", "content:read_drafts"],
      [EDITOR_ROLE],
    );
    event.url.searchParams.set("limit", "abc");
    event.url.searchParams.set("page", "-3");

    await handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]);

    expect(cms.collections.find).toHaveBeenCalledTimes(1);
    const [, options] = cms.collections.find.mock.calls[0];
    expect(options.limit).toBe(50);
    expect(options.page).toBe(1);

    cms.collections.find.mockClear();
    event.url.searchParams.set("limit", "999.9");
    event.url.searchParams.set("page", "2.8");
    await handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]);
    const [, clamped] = cms.collections.find.mock.calls[0];
    expect(clamped.limit).toBe(100);
    expect(clamped.page).toBe(2);
  });

  it("forbids a guest/developer without a draft grant from requesting drafts", async () => {
    const cms = createMockCms();
    const event = readerEvent(
      "dev-1",
      "developer",
      ["collections:read"],
      [{ _id: "developer", name: "developer", permissions: ["collections:read"] }],
    );

    await expect(
      handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.collections.find).not.toHaveBeenCalled();
  });

  it("keeps an actor allowed by the matrix but without draft-read out of the pipeline", async () => {
    const cms = createMockCms({
      ...FORM_SCHEMA,
      permissions: { developer: { view: true, edit: false, write: false } },
    });
    const event = readerEvent(
      "dev-2",
      "developer",
      ["collections:read"],
      [{ _id: "developer", name: "developer", permissions: ["collections:read"] }],
    );

    await expect(
      handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]),
    ).rejects.toMatchObject({ status: 403 });
    expect(cms.collections.find).not.toHaveBeenCalled();
  });

  it("allows an admin (locals.isAdmin) to read pending submissions", async () => {
    const cms = createMockCms();
    const event = createEvent("GET");
    event.locals.user = {
      _id: "admin-1",
      email: "admin@example.com",
      role: "admin",
      permissions: [],
    } as unknown as typeof event.locals.user;
    event.locals.roles = [];
    event.locals.isAdmin = true;

    const res = await handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]);
    expect(res.status).toBe(200);
    expect(cms.collections.find).toHaveBeenCalledTimes(1);
  });

  it("allows an editor holding collections:read_drafts to read pending submissions", async () => {
    const cms = createMockCms();
    const event = readerEvent(
      "editor-1",
      "editor",
      ["collections:read", "collections:read_drafts", "content:read_drafts"],
      [EDITOR_ROLE],
    );

    const res = await handleFormsRoutes(event, cms, TEST_TENANT, ["forms", "contact"]);
    expect(res.status).toBe(200);
    expect(cms.collections.find).toHaveBeenCalledWith(
      "contact",
      expect.objectContaining({
        tenantId: TEST_TENANT,
        publicationFilter: "all",
      }),
    );
  });
});

describe("CRUD tenant guard body tenantId", () => {
  beforeEach(() => {
    (globalThis as { __privateEnv?: unknown }).__privateEnv = { MULTI_TENANT: true };
    resetGuardCache();
    resetSafeQueryCache();
  });

  it("rejects a data tenantId that differs from the ambient tenant", () => {
    expect(() =>
      enforceDataTenantIdSync(
        { title: "Hello", tenantId: "tenant-b" },
        { tenantId: "tenant-a" as DatabaseId },
      ),
    ).toThrow(/Security Violation|tenant/i);
  });

  it("accepts a matching data tenantId", () => {
    const data = { title: "Hello", tenantId: "tenant-a" as DatabaseId };
    expect(enforceDataTenantIdSync(data, { tenantId: "tenant-a" as DatabaseId })).toEqual(data);
  });

  it("still injects options.tenantId when data omits it", () => {
    expect(
      enforceDataTenantIdSync({ title: "Hello" }, { tenantId: "tenant-a" as DatabaseId }),
    ).toEqual({ title: "Hello", tenantId: "tenant-a" });
  });

  it("rejects a mismatched tenant through the guarded CRUD insert", async () => {
    const inner = {
      insert: vi.fn().mockResolvedValue({ success: true, data: { _id: "1" } }),
    } as unknown as ICrudAdapter;
    const guard = createTenantGuardedCrud(inner, "reject");

    await expect(
      (async () =>
        guard.insert("posts", { title: "Hello", tenantId: "tenant-b" } as never, {
          tenantId: "tenant-a" as DatabaseId,
        }))(),
    ).rejects.toThrow(/Security Violation|tenant/i);
    expect(inner.insert).not.toHaveBeenCalled();
  });
});
