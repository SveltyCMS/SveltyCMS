/**
 * @file tests/unit/services/workflow-required-role-validation.test.ts
 * @description A workflow definition that names a role which does not exist is
 * rejected at save time, not discovered by a reviewer at publish time.
 *
 * Regression guard: `requiredRole: "reviewer"` on an install without that role
 * made the step unpassable for EVERY user, and the refusal surfaced only when
 * someone tried to publish ("This transition specifically requires the role:
 * reviewer") — which reads as a permission problem instead of a typo in the
 * definition, so the admin retried instead of fixing it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workflowService } from "@src/services/background/workflow-service";
import type { User } from "@src/databases/auth/types";
import type { WorkflowDefinition } from "@src/types/workflow-types";

const { roles, inserts } = vi.hoisted(() => ({
  roles: { list: [] as { _id: string; name: string; isAdmin?: boolean }[] },
  inserts: { count: 0 },
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    auth: { getAllRoles: async () => roles.list.map((role) => ({ ...role })) },
    crud: {
      findOne: async () => ({ success: true, data: null }),
      findMany: async () => ({ success: true, data: [], total: 0 }),
      insert: async (_collection: string, doc: Record<string, unknown>) => {
        inserts.count += 1;
        return { success: true, data: { ...doc } };
      },
      update: async () => ({ success: true, data: null }),
    },
  },
}));

vi.mock("@src/services/security/audit-service", () => ({
  auditLogService: { logEvent: vi.fn().mockResolvedValue(undefined) },
  AuditEventType: { WORKFLOW_TRANSITION: "workflow.transition" },
}));

const admin = {
  _id: "admin-1",
  email: "admin@example.test",
  role: "admin",
  isAdmin: true,
} as unknown as User;

const definition = (requiredRole?: string): WorkflowDefinition =>
  ({
    _id: "def-1",
    collectionId: "posts",
    name: "Posts workflow",
    states: [
      { id: "draft", label: "Draft", isInitial: true, isFinal: false },
      { id: "published", label: "Published", isInitial: false, isFinal: true },
    ],
    transitions: [
      {
        id: "publish",
        label: "Publish",
        from: "draft",
        to: "published",
        allowedRoles: ["editor"],
        ...(requiredRole ? { requiredRole } : {}),
      },
    ],
  }) as unknown as WorkflowDefinition;

const save = (def: WorkflowDefinition) => workflowService.saveWorkflow(def, admin, undefined);

describe("requiredRole validation at definition save", () => {
  beforeEach(() => {
    roles.list = [
      { _id: "admin", name: "Administrator", isAdmin: true },
      { _id: "developer", name: "Developer" },
      { _id: "editor", name: "Editor" },
    ];
    inserts.count = 0;
  });

  it("rejects a definition naming a role the installation does not have", async () => {
    await expect(save(definition("reviewer"))).rejects.toMatchObject({
      code: "UNKNOWN_REQUIRED_ROLE",
      status: 400,
    });
    // Rejected before anything is written — no half-saved definition.
    expect(inserts.count).toBe(0);
  });

  it("names the offending role and the roles that do exist", async () => {
    await expect(save(definition("reviewer"))).rejects.toThrow(/reviewer/);
    await expect(save(definition("reviewer"))).rejects.toThrow(/admin|developer|editor/);
  });

  it("accepts a definition whose requiredRole exists", async () => {
    const saved = await save(definition("editor"));
    expect(saved._id).toBe("def-1");
    expect(inserts.count).toBe(1);
  });

  it("accepts a definition that resolves the role by display name", async () => {
    const saved = await save(definition("Editor"));
    expect(saved._id).toBe("def-1");
  });

  it("accepts a definition with no requiredRole at all", async () => {
    const saved = await save(definition());
    expect(saved._id).toBe("def-1");
  });

  it("does not block saving when the auth adapter cannot list roles", async () => {
    roles.list = [];
    const saved = await save(definition("reviewer"));
    expect(saved._id).toBe("def-1");
  });
});
