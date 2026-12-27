/**
 * @file tests/unit/api/automation-workflow-security.test.ts
 * @description Unit tests for Automation and Workflow API security: IDOR and
 * tenant isolation for automation flows, plus the workflow admin gate and
 * namespace ownership.
 *
 * Features:
 * - Automation tenant scoping, master-admin override, and cross-tenant IDOR guards
 * - Workflow GET/POST authorization for admins and non-admin rejection
 * - Saves through the workflow service on allowed mutations
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  GET as dispatcherGET,
  POST as dispatcherPOST,
  PATCH as dispatcherPATCH,
  DELETE as dispatcherDELETE,
} from "@src/routes/api/[...path]/+server";
import { automationService } from "@src/services/background/automation/automation-service";
import { createMockUser } from "../utils/mock-factories";
import { SYSTEM_ADMIN_ROLES, createMockMasterAdmin } from "../utils/mock-factories/system-admin";

// Mock automation service
vi.mock("@src/services/background/automation/automation-service", () => ({
  automationService: {
    getFlows: vi.fn().mockResolvedValue([]),
    getFlow: vi.fn().mockResolvedValue(null),
    saveFlow: vi.fn().mockResolvedValue({ success: true }),
    deleteFlow: vi.fn().mockResolvedValue({ success: true }),
    executeFlow: vi.fn().mockResolvedValue({ success: true }),
  },
}));

vi.mock("@src/services/background/workflow-service", () => ({
  workflowService: {
    getWorkflowForCollection: vi.fn().mockResolvedValue({
      _id: "wf1",
      collectionId: "posts",
      states: [{ id: "draft", label: "Draft", color: "#000", isInitial: true }],
      transitions: [],
    }),
    getWorkflowInstance: vi.fn().mockResolvedValue(null),
    saveWorkflow: vi.fn().mockResolvedValue({
      _id: "wf1",
      collectionId: "posts",
      states: [],
      transitions: [],
    }),
    deleteWorkflow: vi.fn().mockResolvedValue(undefined),
    transition: vi.fn(),
  },
}));

// Mock settings service
vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn().mockReturnValue(true),
  getPublicSettingSync: vi.fn().mockReturnValue("mediaFolder"),
  getUntypedSetting: vi.fn().mockResolvedValue(undefined),
}));

describe("automation-security", () => {
  describe("Automation API Security - IDOR and Tenant Isolation", () => {
    const mockUser = createMockUser({ _id: "user1", role: "admin" });
    const mockMasterAdmin = createMockMasterAdmin({
      _id: "admin1",
    });
    const myTenant = "tenant-1";
    const otherTenant = "tenant-2";

    beforeEach(() => {
      vi.clearAllMocks();
    });

    describe("List Automations (GET /api/automations)", () => {
      it("should allow authenticated users with tenantId", async () => {
        const event = {
          locals: { user: mockUser, tenantId: myTenant, __testBypass: true },
          params: { path: "automations" },
          request: { method: "GET", headers: new Headers() },
          url: new URL("http://localhost/api/automations"),
          cookies: { get: vi.fn() },
        } as any;

        await dispatcherGET(event);
        expect(automationService.getFlow).toHaveBeenCalledWith(undefined, myTenant);
      });

      it("should allow a master/system admin to override tenantId via query parameter", async () => {
        const event = {
          locals: {
            user: mockMasterAdmin,
            roles: SYSTEM_ADMIN_ROLES,
            tenantId: myTenant,
            __testBypass: true,
          },
          params: { path: "automations" },
          request: { method: "GET", headers: new Headers() },
          url: new URL(`http://localhost/api/automations?tenantId=${otherTenant}`),
          cookies: { get: vi.fn() },
        } as any;

        await dispatcherGET(event);
        expect(automationService.getFlow).toHaveBeenCalledWith(undefined, otherTenant);
      });

      it("should prevent regular admin from overriding tenantId", async () => {
        const event = {
          locals: { user: mockUser, tenantId: myTenant, __testBypass: true },
          params: { path: "automations" },
          request: { method: "GET", headers: new Headers() },
          url: new URL(`http://localhost/api/automations?tenantId=${otherTenant}`),
          cookies: { get: vi.fn() },
        } as any;

        const response = await dispatcherGET(event);
        expect(response.status).toBe(403);
        expect(automationService.getFlow).not.toHaveBeenCalledWith(undefined, otherTenant);
      });
    });

    describe("IDOR Protection for specific Automations ([id])", () => {
      const flowId = "flow-1";

      it("should prevent getting a flow that belongs to another tenant", async () => {
        (automationService.getFlow as any).mockResolvedValue(null);

        const event = {
          params: { path: `automations/${flowId}` },
          locals: { user: mockUser, tenantId: myTenant, __testBypass: true },
          request: { method: "GET", headers: new Headers() },
          url: new URL(`http://localhost/api/automations/${flowId}`),
          cookies: { get: vi.fn() },
        } as any;

        const response = await dispatcherGET(event);
        expect(response.status).toBe(404);
        expect(automationService.getFlow).toHaveBeenCalledWith(flowId, myTenant);
      });

      it("should allow getting if the flow belongs to the current tenant", async () => {
        (automationService.getFlow as any).mockResolvedValue({
          id: flowId,
          tenantId: myTenant,
        } as any);

        const event = {
          params: { path: `automations/${flowId}` },
          locals: { user: mockUser, tenantId: myTenant, __testBypass: true },
          request: { method: "GET", headers: new Headers() },
          url: new URL(`http://localhost/api/automations/${flowId}`),
          cookies: { get: vi.fn() },
        } as any;

        const response = await dispatcherGET(event);
        expect(response.status).toBe(200);
        expect(automationService.getFlow).toHaveBeenCalledWith(flowId, myTenant);
      });

      it("should allow authenticated users with tenantId", async () => {
        const event = {
          locals: { user: mockUser, tenantId: myTenant, __testBypass: true },
          params: { path: "automations" },
          request: {
            method: "POST",
            json: vi.fn().mockResolvedValue({
              name: "New Flow",
              trigger: { type: "event", events: ["entry:create"] },
              operations: [],
            }),
            headers: new Headers(),
          },
          url: new URL("http://localhost/api/automations"),
          cookies: { get: vi.fn() },
        } as any;

        const response = await dispatcherPOST(event);
        expect(response.status).toBe(201);
        expect(automationService.saveFlow).toHaveBeenCalled();
      });

      it("should prevent updating a flow that belongs to another tenant", async () => {
        (automationService.getFlow as any).mockResolvedValue(null);

        const event = {
          params: { path: `automations/${flowId}` },
          locals: { user: mockUser, tenantId: myTenant, __testBypass: true },
          request: {
            method: "PATCH",
            json: vi.fn().mockResolvedValue({ name: "Updated" }),
            headers: new Headers(),
          },
          url: new URL(`http://localhost/api/automations/${flowId}`),
          cookies: { get: vi.fn() },
        } as any;

        const response = await dispatcherPATCH(event);
        expect(response.status).toBe(404);
        expect(automationService.saveFlow).not.toHaveBeenCalled();
      });

      it("should prevent deleting a flow that belongs to another tenant", async () => {
        (automationService.getFlow as any).mockResolvedValue(null);

        const event = {
          params: { path: `automations/${flowId}` },
          locals: { user: mockUser, tenantId: myTenant, __testBypass: true },
          request: { method: "DELETE", headers: new Headers() },
          url: new URL(`http://localhost/api/automations/${flowId}`),
          cookies: { get: vi.fn() },
        } as any;

        const response = await dispatcherDELETE(event);
        expect(response.status).toBe(404);
        expect(automationService.deleteFlow).not.toHaveBeenCalled();
      });
    });
  });
});

describe("workflow-security", () => {
  describe("Workflow API Security", () => {
    const admin = createMockUser({ _id: "admin1", role: "admin", isAdmin: true });
    const editor = createMockUser({ _id: "ed1", role: "editor", isAdmin: false });

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("GET /api/workflows?collectionId allows authenticated admin", async () => {
      const event = {
        locals: { user: admin, tenantId: "t1", __testBypass: true },
        params: { path: "workflows" },
        request: { method: "GET", headers: new Headers() },
        url: new URL("http://localhost/api/workflows?collectionId=posts"),
        cookies: { get: vi.fn() },
      } as any;

      const res = await dispatcherGET(event);
      expect(res.status).toBeLessThan(400);
    });

    it("POST /api/workflows rejects non-admin", async () => {
      const event = {
        locals: { user: editor, tenantId: "t1", __testBypass: true },
        params: { path: "workflows" },
        request: {
          method: "POST",
          headers: new Headers({ "Content-Type": "application/json" }),
          json: async () => ({
            collectionId: "posts",
            states: [
              { id: "draft", label: "Draft", color: "#000", isInitial: true },
              { id: "done", label: "Done", color: "#0f0", isFinal: true },
            ],
            transitions: [],
          }),
        },
        url: new URL("http://localhost/api/workflows"),
        cookies: { get: vi.fn() },
      } as any;

      const res = await dispatcherPOST(event);
      expect(res.status).toBe(403);
    });

    it("POST /api/workflows allows admin", async () => {
      const { workflowService } = await import("@src/services/background/workflow-service");
      const event = {
        locals: { user: admin, tenantId: "t1", __testBypass: true },
        params: { path: "workflows" },
        request: {
          method: "POST",
          headers: new Headers({ "Content-Type": "application/json" }),
          json: async () => ({
            collectionId: "posts",
            states: [
              { id: "draft", label: "Draft", color: "#000", isInitial: true },
              { id: "done", label: "Done", color: "#0f0", isFinal: true },
            ],
            transitions: [],
          }),
        },
        url: new URL("http://localhost/api/workflows"),
        cookies: { get: vi.fn() },
      } as any;

      const res = await dispatcherPOST(event);
      expect(res.status).toBeLessThan(400);
      expect(workflowService.saveWorkflow).toHaveBeenCalled();
    });
  });
});
