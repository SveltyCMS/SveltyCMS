/**
 * @file tests/unit/plugins/smart-importer-permissions.test.ts
 * @description The Smart Importer mutation actions must be gated on the
 * collection-builder permission (admins bypass) for import, dryRun, scaffold and
 * rollback — not just when importing into a not-yet-existing collection.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/databases/auth/permissions", () => ({
  hasCollectionBuilderPermission: vi.fn(),
}));

vi.mock("@plugins/smart-importer/import-runner", () => ({
  PRO_PLATFORMS: new Set<string>(),
  MigrationLicenseError: class MigrationLicenseError extends Error {},
  MigrationDeltaError: class MigrationDeltaError extends Error {},
  MigrationPiiError: class MigrationPiiError extends Error {},
  getMigrationLicenseTier: vi.fn(),
  prepareMigrationEnvelope: vi.fn(),
  runMigrationImport: vi.fn(),
}));

vi.mock("@plugins/smart-importer/infer-collection", () => ({
  inferTargetCollectionFromMigration: vi.fn(() => "posts"),
  inferTargetCollectionsForContentTypes: vi.fn(() => ({})),
  normalizeContentTypeTargets: vi.fn(() => ({})),
  resolveTargetCollection: vi.fn(() => "posts"),
}));

vi.mock("@plugins/smart-importer/known-mappings", () => ({
  getKnownMappingsForFormat: vi.fn(() => []),
}));

vi.mock("@plugins/smart-importer/csv-detect", () => ({
  detectCsv: vi.fn(),
}));

vi.mock("@plugins/smart-importer/json-detect", () => ({
  detectJsonFormat: vi.fn(),
}));

vi.mock("@plugins/smart-importer/parsers/wordpress", () => ({
  detectWordPressContentTypes: vi.fn(),
}));

import { hasCollectionBuilderPermission } from "@src/databases/auth/permissions";
import { actions } from "@plugins/smart-importer/migration-page.server";

type ActionFailure = { status: number; data: Record<string, unknown> };

function makeLocals(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    user: { _id: "u-1", email: "editor@example.com", role: "editor" },
    roles: [],
    isAdmin: false,
    tenantId: "t1",
    ...overrides,
  };
}

function makeEvent(locals: Record<string, unknown>) {
  return {
    request: new Request("http://localhost/", { method: "POST", body: new FormData() }),
    locals,
  } as unknown as Parameters<typeof actions.dryRun>[0];
}

describe("smart-importer action permission gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("dryRun is refused without the collection-builder permission (403)", async () => {
    vi.mocked(hasCollectionBuilderPermission).mockReturnValue(false);
    const result = (await actions.dryRun(makeEvent(makeLocals()))) as ActionFailure;
    expect(result.status).toBe(403);
    expect(String(result.data.error)).toContain("config:collectionbuilder");
  });

  it("import is refused without the collection-builder permission (403)", async () => {
    vi.mocked(hasCollectionBuilderPermission).mockReturnValue(false);
    const result = (await actions.import(makeEvent(makeLocals()))) as ActionFailure;
    expect(result.status).toBe(403);
    expect(String(result.data.error)).toContain("config:collectionbuilder");
  });

  it("rollback is refused without the collection-builder permission (403)", async () => {
    vi.mocked(hasCollectionBuilderPermission).mockReturnValue(false);
    const result = (await actions.rollback(makeEvent(makeLocals()))) as ActionFailure;
    expect(result.status).toBe(403);
    expect(String(result.data.error)).toContain("config:collectionbuilder");
  });

  it("scaffoldCollection is still refused without the collection-builder permission (403)", async () => {
    vi.mocked(hasCollectionBuilderPermission).mockReturnValue(false);
    const result = (await actions.scaffoldCollection(makeEvent(makeLocals()))) as ActionFailure;
    expect(result.status).toBe(403);
    expect(String(result.data.error)).toContain("config:collectionbuilder");
  });

  it("anonymous callers are refused with 401 before any work", async () => {
    vi.mocked(hasCollectionBuilderPermission).mockReturnValue(false);
    const result = (await actions.import(makeEvent(makeLocals({ user: null })))) as ActionFailure;
    expect(result.status).toBe(401);
  });

  it("lets a builder/admin caller past the gate (dryRun proceeds to validation)", async () => {
    vi.mocked(hasCollectionBuilderPermission).mockReturnValue(true);
    const result = (await actions.dryRun(makeEvent(makeLocals()))) as ActionFailure;
    // Not 401/403: the gate passed, so dryRun reaches its file/format check.
    expect(result.status).toBe(400);
    expect(String(result.data.error)).toContain("File and format required");
  });
});
