/**
 * @file tests/unit/services/automationService.test.ts
 * @description Unit tests for the Automation Service
 *
 * Tests:
 * - Initialization
 * - Flow CRUD
 * - Execution Logic
 */

import { automationService } from "@src/services/background/automation/automation-service";
import { webhookService } from "@src/services/background/webhook-service";
import { TokenRegistry } from "@src/services/token/engine";
import * as TokenEngine from "@src/services/token/engine";
import { sendMail } from "@utils/email.server";
import { aiService } from "@src/services/core/ai-service";

// Operation executors that reach out to external collaborators are mocked so the
// chain resolves to its `return { result: true }` branch without real network/DB I/O.
vi.mock("@utils/email.server", () => ({
  sendMail: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("@src/services/core/ai-service", () => ({
  aiService: {
    process: vi.fn().mockResolvedValue("Concise summary"),
    translate: vi.fn().mockResolvedValue("Übersetzter Text"),
    enrichText: vi.fn().mockResolvedValue("Enriched text"),
  },
}));

// Access global mocks from bun-preload.ts
const mockDbAdapter = (globalThis as any).mockDbAdapter;
const mockEventBus = (globalThis as any).mockEventBus;

/** Flush pending microtasks so fire-and-forget `persistLogs` settles. */
const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("AutomationService", () => {
  beforeEach(() => {
    // Mock Token Engine to avoid heavy dependencies and timeouts
    vi.spyOn(TokenRegistry, "resolve").mockResolvedValue("");
    vi.spyOn(TokenRegistry, "getTokens").mockReturnValue({
      collection: [],
      entry: [],
      user: [],
      site: [],
      system: [],
      recentlyUsed: [],
    });
    vi.spyOn(TokenRegistry, "clearCache").mockImplementation(() => {});

    // Use type assertion to silence "always defined" warning if necessary, or just call it
    const replaceTokensSpy = TokenEngine.replaceTokens as any;
    if (replaceTokensSpy) {
      vi.spyOn(TokenEngine, "replaceTokens").mockImplementation((t) => Promise.resolve(t));
    }

    // Use spyOn for common database mocks to allow restoreAllMocks to work correctly
    vi.spyOn(mockDbAdapter.auth, "getUserCount").mockResolvedValue(10);

    mockDbAdapter.system.preferences.set.mockClear();
    mockDbAdapter.crud.update.mockClear();
    mockEventBus.on.mockClear();
    automationService.invalidateCache();
    // The in-memory run-history buffer is a singleton on the service and would
    // otherwise leak between tests in this file.
    (automationService as any).executionLogsByTenant?.clear();
    // Reset initialized state for testing
    (automationService as any).initialized = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("init", () => {
    it("should register wildcard listener on EventBus", () => {
      automationService.init();
      expect(mockEventBus.on).toHaveBeenCalledWith("*", expect.any(Function));
    });
  });

  describe("Flow CRUD", () => {
    it("should load flows from database", async () => {
      const mockFlows = [
        {
          id: "flow-1",
          name: "Test Flow",
          active: true,
          trigger: {} as any,
          operations: [] as any[],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          tenantId: "tenant-1",
        },
      ];
      mockDbAdapter.system.preferences.get.mockReturnValue(
        Promise.resolve({ success: true, data: mockFlows as any }),
      );

      const flows = await automationService.getFlows("tenant-1");
      expect(flows as any).toEqual(mockFlows);
      expect(mockDbAdapter.system.preferences.get).toHaveBeenCalledWith("automations_config", {
        scope: "system",
        tenantId: "tenant-1",
      });
    });

    it("should save a new flow", async () => {
      const newFlow = { name: "New Automation", active: true } as any;
      const saved = await automationService.saveFlow(newFlow, "tenant-1");

      expect(saved.id).toBeDefined();
      expect(saved.name).toBe("New Automation");
      expect(mockDbAdapter.system.preferences.set).toHaveBeenCalled();
    });

    it("should skip a stored flow with malformed operations", async () => {
      mockDbAdapter.system.preferences.get.mockReturnValue(
        Promise.resolve({
          success: true,
          data: [
            {
              id: "flow-good",
              name: "Good",
              trigger: { type: "event", events: [] },
              operations: [],
            },
            {
              id: "flow-bad",
              name: "Bad",
              trigger: { type: "event", events: [] },
              operations: { not: "an array" },
            },
          ],
        }),
      );
      automationService.invalidateCache("tenant-malformed");

      const flows = await automationService.getFlows("tenant-malformed");

      expect(flows.map((flow) => flow.id)).toEqual(["flow-good"]);
    });

    it("should delete a flow", async () => {
      const mockFlows = [
        {
          id: "flow-1",
          name: "Delete Me",
          trigger: {} as any,
          operations: [] as any[],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          tenantId: "tenant-1",
        },
      ];
      mockDbAdapter.system.preferences.get.mockReturnValue(
        Promise.resolve({ success: true, data: mockFlows as any }),
      );

      await automationService.deleteFlow("flow-1", "tenant-1");
      expect(mockDbAdapter.system.preferences.set).toHaveBeenCalledWith("automations_config", [], {
        scope: "system",
        tenantId: "tenant-1",
      });
    });
  });

  describe("Execution Logic (Basic)", () => {
    it("should execute a log operation successfully", async () => {
      const flow = {
        id: "flow-1",
        name: "Log Flow",
        operations: [
          {
            id: "op-1",
            type: "log",
            config: { message: "Hello", level: "info" },
          },
        ],
      } as any;

      const payload = {
        event: "test",
        timestamp: new Date().toISOString(),
      } as any;
      const result = await automationService.executeFlow(flow, payload);

      expect(result.status).toBe("success");
      expect(result.operationResults[0].status).toBe("success");
      expect(result.operationResults[0].output).toBe("Hello");
    });

    it("dispatches only event-indexed flows (skips unmatched events)", async () => {
      const executeSpy = vi.spyOn(automationService, "executeFlow").mockResolvedValue({
        status: "success",
        operationResults: [],
      } as never);
      mockDbAdapter.system.preferences.get.mockReturnValue(
        Promise.resolve({
          success: true,
          data: [
            {
              id: "create-posts",
              name: "On create",
              active: true,
              trigger: { type: "event", events: ["entry:create"], collections: ["posts"] },
              operations: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              tenantId: "tenant-1",
            },
            {
              id: "on-delete",
              name: "On delete",
              active: true,
              trigger: { type: "event", events: ["entry:delete"] },
              operations: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              tenantId: "tenant-1",
            },
            {
              id: "inactive",
              name: "Off",
              active: false,
              trigger: { type: "event", events: ["entry:create"] },
              operations: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              tenantId: "tenant-1",
            },
          ],
        }),
      );
      automationService.invalidateCache("tenant-1");
      await (
        automationService as unknown as { handleEvent: (p: unknown) => Promise<void> }
      ).handleEvent({
        event: "entry:create",
        tenantId: "tenant-1",
        collection: "posts",
      });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy.mock.calls[0][0].id).toBe("create-posts");

      executeSpy.mockClear();
      await (
        automationService as unknown as { handleEvent: (p: unknown) => Promise<void> }
      ).handleEvent({
        event: "media:upload",
        tenantId: "tenant-1",
      });
      expect(executeSpy).not.toHaveBeenCalled();
    });

    it("queues webhook operations on the durable delivery queue", async () => {
      const dispatchSpy = vi.spyOn(webhookService, "dispatchDelivery").mockResolvedValue(undefined);
      const flow = {
        id: "flow-webhook",
        name: "Hook Flow",
        tenantId: "tenant-1",
        operations: [
          {
            id: "op-hook",
            type: "webhook",
            config: {
              url: "https://example.com/hook",
              method: "PUT",
              secret: "hmac-secret",
              headers: { "X-Test": "1" },
              body: '{"ok":true}',
            },
          },
        ],
      } as any;
      const payload = {
        event: "entry:publish",
        tenantId: "tenant-1",
        timestamp: new Date().toISOString(),
        data: {},
      } as any;

      const result = await automationService.executeFlow(flow, payload);

      expect(result.status).toBe("success");
      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "automation:flow-webhook",
          name: "Automation: Hook Flow",
          url: "https://example.com/hook",
          secret: "hmac-secret",
          headers: { "X-Test": "1" },
          tenantId: "tenant-1",
        }),
        "entry:publish",
        payload,
        { body: '{"ok":true}', method: "PUT", allowHttp: false },
      );
    });

    it("should stop chain on condition failure", async () => {
      const flow = {
        id: "flow-1",
        name: "Condition Flow",
        operations: [
          {
            id: "op-1",
            type: "condition",
            config: { field: "status", operator: "equals", value: "published" },
          },
          { id: "op-2", type: "log", config: { message: "Should not run" } },
        ],
      } as any;

      const payload = {
        event: "test",
        data: { status: "draft" }, // Fails condition
        timestamp: new Date().toISOString(),
      } as any;

      const result = await automationService.executeFlow(flow, payload);

      expect(result.status).toBe("skipped");
      expect(result.operationResults).toHaveLength(1);
      expect(result.operationResults[0].status).toBe("skipped");
    });
  });

  describe("Operation executors report success", () => {
    it("executes an email operation and reaches the success return", async () => {
      const flow = {
        id: "flow-email",
        name: "Email Flow",
        tenantId: "tenant-1",
        operations: [
          {
            id: "op-email",
            type: "email",
            config: { to: "ops@example.test", subject: "Heads up", body: "<p>Body</p>" },
          },
        ],
      } as any;
      const payload = {
        event: "entry:publish",
        tenantId: "tenant-1",
        timestamp: new Date().toISOString(),
      } as any;

      const result = await automationService.executeFlow(flow, payload);

      expect(result.status).toBe("success");
      expect(result.operationResults[0].status).toBe("success");
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({ recipientEmail: "ops@example.test", subject: "Heads up" }),
      );
    });

    it("executes a set_field operation and writes the entry field", async () => {
      const flow = {
        id: "flow-set-field",
        name: "Set Field Flow",
        tenantId: "tenant-1",
        operations: [
          { id: "op-set", type: "set_field", config: { field: "summary", value: "Auto-filled" } },
        ],
      } as any;
      const payload = {
        event: "entry:create",
        tenantId: "tenant-1",
        entryId: "entry-1",
        collection: "posts",
        timestamp: new Date().toISOString(),
      } as any;

      const result = await automationService.executeFlow(flow, payload);

      expect(result.status).toBe("success");
      expect(result.operationResults[0].status).toBe("success");
      expect(mockDbAdapter.crud.update).toHaveBeenCalledWith(
        "posts",
        "entry-1",
        { summary: "Auto-filled" },
        { tenantId: "tenant-1" },
      );
    });

    it("executes an agentic_task operation via the AI service", async () => {
      const flow = {
        id: "flow-agentic",
        name: "Agentic Flow",
        tenantId: "tenant-1",
        operations: [
          {
            id: "op-ai",
            type: "agentic_task",
            config: { taskType: "summarize", prompt: "Summarize this article" },
          },
        ],
      } as any;
      const payload = {
        event: "entry:create",
        tenantId: "tenant-1",
        timestamp: new Date().toISOString(),
      } as any;

      const result = await automationService.executeFlow(flow, payload);

      expect(result.status).toBe("success");
      expect(result.operationResults[0].status).toBe("success");
      expect(aiService.process).toHaveBeenCalledWith(
        "Summarize this content concisely.",
        "Summarize this article",
      );
    });

    it("treats an unknown operation type as a no-op success", async () => {
      const flow = {
        id: "flow-unknown",
        name: "Unknown Flow",
        tenantId: "tenant-1",
        operations: [{ id: "op-unknown", type: "made-up-operation", config: {} }],
      } as any;
      const payload = {
        event: "entry:create",
        tenantId: "tenant-1",
        timestamp: new Date().toISOString(),
      } as any;

      const result = await automationService.executeFlow(flow, payload);

      expect(result.status).toBe("success");
      expect(result.operationResults[0].status).toBe("success");
    });
  });

  describe("Execution log ring buffer", () => {
    it("bounds the in-memory history to MAX_LOGS and isolates tenants", async () => {
      (automationService as any).executionLogsByTenant.clear();
      const flow = {
        id: "flow-buffer",
        name: "Buffer Flow",
        tenantId: "tenant-buffer",
        operations: [{ id: "op-log", type: "log", config: { message: "x", level: "info" } }],
      } as any;
      const payload = {
        event: "entry:create",
        tenantId: "tenant-buffer",
        timestamp: new Date().toISOString(),
      } as any;

      // 101 runs: the 101st insert triggers the ring-buffer trim (`buffer.length = MAX_LOGS`).
      for (let i = 0; i < 101; i += 1) {
        await automationService.executeFlow(flow, payload);
      }

      const bounded = await automationService.getLogs(undefined, "tenant-buffer");
      expect(bounded).toHaveLength(100);

      // A different tenant owns its own bucket — the trimmed buffer never leaks across.
      expect((automationService as any).executionLogsByTenant.get("tenant-buffer")).toHaveLength(
        100,
      );
      expect((automationService as any).executionLogsByTenant.get("tenant-other")).toBeUndefined();
    });
  });

  describe("Execution log persistence", () => {
    it("persists a bounded tenant-scoped run history after a run", async () => {
      mockDbAdapter.system.preferences.set.mockClear();
      const flow = {
        id: "flow-persist",
        name: "Persist Flow",
        tenantId: "tenant-persist",
        operations: [{ id: "op-log", type: "log", config: { message: "hi", level: "info" } }],
      } as any;
      const payload = {
        event: "entry:create",
        tenantId: "tenant-persist",
        timestamp: new Date().toISOString(),
      } as any;

      const result = await automationService.executeFlow(flow, payload);
      await flushMicrotasks();

      const persistCall = mockDbAdapter.system.preferences.set.mock.calls.find(
        (call: any[]) => call[0] === "automations_execution_logs",
      );
      expect(persistCall).toBeDefined();
      expect(persistCall[1]).toHaveLength(1);
      expect(persistCall[1][0].id).toBe(result.id);
      expect(persistCall[2]).toEqual({ scope: "system", tenantId: "tenant-persist" });
    });

    it("skips persistence when the adapter has no system namespace", async () => {
      const originalSystem = mockDbAdapter.system;
      mockDbAdapter.system = null;
      try {
        await expect(
          (automationService as any).persistLogs("tenant-x", []),
        ).resolves.toBeUndefined();
      } finally {
        mockDbAdapter.system = originalSystem;
      }
    });

    it("swallows a throwing preferences.set during persistence", async () => {
      mockDbAdapter.system.preferences.set.mockRejectedValueOnce(new Error("boom"));
      await expect((automationService as any).persistLogs("tenant-x", [])).resolves.toBeUndefined();
    });

    it("loadLogs returns [] when the adapter has no system namespace", async () => {
      const originalSystem = mockDbAdapter.system;
      mockDbAdapter.system = null;
      try {
        await expect((automationService as any).loadLogs("tenant-x")).resolves.toEqual([]);
      } finally {
        mockDbAdapter.system = originalSystem;
      }
    });

    it("loadLogs returns [] when preferences.get throws", async () => {
      mockDbAdapter.system.preferences.get.mockRejectedValueOnce(new Error("boom"));
      await expect((automationService as any).loadLogs("tenant-x")).resolves.toEqual([]);
    });

    it("loadLogs returns [] when the stored value is not an array", async () => {
      mockDbAdapter.system.preferences.get.mockResolvedValueOnce({
        success: true,
        data: { not: "an array" },
      });
      await expect((automationService as any).loadLogs("tenant-x")).resolves.toEqual([]);
    });
  });

  describe("getLogs first-load from preferences", () => {
    it("loads persisted logs on first access and caches them", async () => {
      const stored: any[] = [
        { id: "log-1", automationId: "flow-a" },
        { id: "log-2", automationId: "flow-b" },
      ];
      mockDbAdapter.system.preferences.get.mockClear();
      mockDbAdapter.system.preferences.get.mockResolvedValueOnce({ success: true, data: stored });
      (automationService as any).executionLogsByTenant.clear();

      const first = await automationService.getLogs(undefined, "tenant-first-load");
      expect(first).toEqual(stored);

      const second = await automationService.getLogs(undefined, "tenant-first-load");
      expect(second).toEqual(stored);
      expect(mockDbAdapter.system.preferences.get).toHaveBeenCalledTimes(1);
    });

    it("filters persisted logs by automationId", async () => {
      const stored = [
        { id: "log-1", automationId: "flow-a" },
        { id: "log-2", automationId: "flow-b" },
      ];
      mockDbAdapter.system.preferences.get.mockResolvedValueOnce({ success: true, data: stored });
      (automationService as any).executionLogsByTenant.clear();

      const filtered = await automationService.getLogs("flow-a", "tenant-filter");
      expect(filtered.map((log: any) => log.id)).toEqual(["log-1"]);
    });

    it("defaults to the global tenant bucket when no tenant is passed", async () => {
      const stored: any[] = [{ id: "log-global", automationId: "flow-global" }];
      mockDbAdapter.system.preferences.get.mockClear();
      mockDbAdapter.system.preferences.get.mockResolvedValueOnce({ success: true, data: stored });
      (automationService as any).executionLogsByTenant.clear();

      const logs = await automationService.getLogs(undefined);
      expect(logs).toEqual(stored);
      expect(mockDbAdapter.system.preferences.get).toHaveBeenCalledWith(
        "automations_execution_logs",
        { scope: "system", tenantId: "global" },
      );
    });
  });
});
