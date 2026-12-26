/**
 * @file tests/unit/services/ai-chat.test.ts
 * @description Unit tests for tenant-scoped, bounded ChatMemory and the pluggable
 * ChatProcessor seam/registry.
 *
 * ### Features:
 * - tenant + conversation key isolation, window bounds, validation and reset (memory)
 * - default processor delegates to `AIService.chat` (lazy import), bounds re-applied
 * - tenant/system prompt context forwarded, custom processors registered/resolved
 * - unknown processor ids fail closed, AbortSignal short-circuits processing
 * - stable conversation-id derivation
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheService } from "@src/databases/cache/cache-service";
import {
  CHAT_MEMORY_TTL_SECONDS,
  ChatMemory,
  createConversationId,
  isValidConversationId,
  MAX_CHAT_MEMORY_TOTAL_CHARS,
  MAX_CHAT_MEMORY_TURN_CHARS,
  MAX_CHAT_MEMORY_TURNS,
} from "@src/services/ai/chat-memory";
import {
  DEFAULT_CHAT_PROCESSOR_ID,
  DefaultChatProcessor,
  getChatProcessor,
  registerChatProcessor,
  resetChatProcessors,
  type ChatProcessor,
} from "@src/services/ai/chat-processor";
import { AppError } from "@utils/error-handling";

const { isMultiTenantMock } = vi.hoisted(() => ({
  isMultiTenantMock: vi.fn<() => boolean>(() => false),
}));

const { chatMock } = vi.hoisted(() => ({
  chatMock: vi.fn<(...args: unknown[]) => Promise<string>>(),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: isMultiTenantMock,
}));

vi.mock("@src/services/core/ai-service", () => ({
  aiService: { chat: chatMock },
}));

vi.mock("@utils/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe("ai-chat-memory", () => {
  const store = new Map<string, unknown>();

  beforeEach(() => {
    store.clear();
    isMultiTenantMock.mockReturnValue(false);
    vi.mocked(cacheService.get).mockImplementation(
      async (key: string) => (store.get(key) as never) ?? null,
    );
    vi.mocked(cacheService.set).mockImplementation(async (key: string, value: unknown) => {
      store.set(key, value);
    });
    vi.mocked(cacheService.delete).mockImplementation(async (key: string) => {
      store.delete(key);
      return true;
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("ChatMemory", () => {
    it("scopes turns by tenant and conversation", async () => {
      const memory = new ChatMemory();

      await memory.append("tenant-a", "conv-1", { role: "user", content: "hello" });
      await memory.append("tenant-b", "conv-1", { role: "user", content: "other" });

      expect(await memory.get("tenant-a", "conv-1")).toMatchObject([
        { role: "user", content: "hello" },
      ]);
      expect(await memory.get("tenant-b", "conv-1")).toMatchObject([
        { role: "user", content: "other" },
      ]);
      expect(await memory.get("tenant-a", "conv-2")).toEqual([]);
    });

    it("writes the explicit tenant-scoped key with a 24h TTL", async () => {
      const memory = new ChatMemory();
      await memory.append("tenant-a", "conv-1", { role: "user", content: "hello" });

      expect(cacheService.set).toHaveBeenCalledWith(
        "ai:chat:memory:tenant-a:anonymous:conv-1",
        expect.any(Array),
        CHAT_MEMORY_TTL_SECONDS,
      );
    });

    it("keeps only the most recent 40 turns", async () => {
      const memory = new ChatMemory();

      for (let index = 0; index < MAX_CHAT_MEMORY_TURNS + 5; index++) {
        await memory.append("tenant-a", "conv-1", {
          role: index % 2 === 0 ? "user" : "assistant",
          content: `turn-${index}`,
        });
      }

      const turns = await memory.get("tenant-a", "conv-1");
      expect(turns).toHaveLength(MAX_CHAT_MEMORY_TURNS);
      expect(turns[0].content).toBe("turn-5");
      expect(turns.at(-1)?.content).toBe(`turn-${MAX_CHAT_MEMORY_TURNS + 4}`);
    });

    it("caps a single turn at 8,000 characters", async () => {
      const memory = new ChatMemory();
      const turns = await memory.append("tenant-a", "conv-1", {
        role: "user",
        content: "x".repeat(20_000),
      });

      expect(turns).toHaveLength(1);
      expect(turns[0].content).toHaveLength(MAX_CHAT_MEMORY_TURN_CHARS);
    });

    it("drops oldest whole turns when the total budget is exceeded", async () => {
      const memory = new ChatMemory();

      for (let index = 0; index < 10; index++) {
        await memory.append("tenant-a", "conv-1", {
          role: index % 2 === 0 ? "user" : "assistant",
          content: String.fromCharCode(65 + index).repeat(MAX_CHAT_MEMORY_TURN_CHARS),
        });
      }

      const turns = await memory.get("tenant-a", "conv-1");
      expect(turns).toHaveLength(MAX_CHAT_MEMORY_TOTAL_CHARS / MAX_CHAT_MEMORY_TURN_CHARS);
      expect(turns[0].content.startsWith("G")).toBe(true);
      // Every retained turn is whole — never a partial turn.
      expect(turns.every((turn) => turn.content.length === MAX_CHAT_MEMORY_TURN_CHARS)).toBe(true);
    });

    it("rejects malformed conversation ids", async () => {
      const memory = new ChatMemory();
      await expect(
        memory.append("tenant-a", "not a valid id!", { role: "user", content: "hello" }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(memory.get("tenant-a", "../escape")).rejects.toMatchObject({ status: 400 });
    });

    it("requires a tenant when MULTI_TENANT is enabled", async () => {
      isMultiTenantMock.mockReturnValue(true);
      const memory = new ChatMemory();

      await expect(
        memory.append(null, "conv-1", { role: "user", content: "hello" }),
      ).rejects.toMatchObject({ status: 400, code: "TENANT_REQUIRED" });
    });

    it("uses the global scope in single-tenant mode", async () => {
      const memory = new ChatMemory();
      await memory.append(null, "conv-1", { role: "user", content: "hello" });

      expect(cacheService.set).toHaveBeenCalledWith(
        "ai:chat:memory:global:anonymous:conv-1",
        expect.any(Array),
        CHAT_MEMORY_TTL_SECONDS,
      );
    });

    it("reset clears the mirror and the cache entry", async () => {
      const memory = new ChatMemory();
      await memory.append("tenant-a", "conv-1", { role: "user", content: "hello" });

      await memory.reset("tenant-a", "conv-1");

      expect(cacheService.delete).toHaveBeenCalledWith("ai:chat:memory:tenant-a:anonymous:conv-1");
      expect(await memory.get("tenant-a", "conv-1")).toEqual([]);
    });
  });

  describe("conversation ids", () => {
    it("validates the allowed grammar", () => {
      expect(isValidConversationId("user-abc_123")).toBe(true);
      expect(isValidConversationId("a".repeat(128))).toBe(true);
      expect(isValidConversationId("a".repeat(129))).toBe(false);
      expect(isValidConversationId("bad:id")).toBe(false);
    });

    it("derives a stable, grammar-safe id for authenticated users", () => {
      const id = createConversationId("user@example.com");
      expect(id).toBe("user-user-example-com");
      expect(isValidConversationId(id)).toBe(true);
      expect(createConversationId("abc")).toBe(createConversationId("abc"));
    });

    it("generates a random id for anonymous callers", () => {
      const first = createConversationId(null);
      const second = createConversationId(null);
      expect(first).not.toBe(second);
      expect(isValidConversationId(first)).toBe(true);
    });
  });
});

describe("ai-chat-processor", () => {
  describe("ChatProcessor registry", () => {
    beforeEach(() => {
      resetChatProcessors();
      chatMock.mockReset();
      chatMock.mockResolvedValue("assistant answer");
    });

    afterEach(() => {
      resetChatProcessors();
    });

    it("resolves the default processor without an id", () => {
      const processor = getChatProcessor();
      expect(processor.id).toBe(DEFAULT_CHAT_PROCESSOR_ID);
      expect(processor).toBeInstanceOf(DefaultChatProcessor);
    });

    it("registers and resolves a custom processor by id", async () => {
      const custom: ChatProcessor = {
        id: "custom-agent",
        process: vi.fn().mockResolvedValue({ text: "custom", model: "agent-1" }),
      };

      registerChatProcessor(custom);
      expect(getChatProcessor("custom-agent")).toBe(custom);
      await expect(
        getChatProcessor("custom-agent").process({
          message: "hello",
          history: [],
        }),
      ).resolves.toEqual({ text: "custom", model: "agent-1" });
    });

    it("fails closed for an unknown configured processor id", () => {
      expect(() => getChatProcessor("missing-processor")).toThrowError(AppError);
      try {
        getChatProcessor("missing-processor");
      } catch (err) {
        expect((err as AppError).status).toBe(503);
        expect((err as AppError).code).toBe("CHAT_PROCESSOR_UNAVAILABLE");
      }
    });

    it("restores only the default processor on reset", () => {
      registerChatProcessor({
        id: "temporary",
        process: vi.fn().mockResolvedValue({ text: "temporary" }),
      });
      expect(getChatProcessor("temporary").id).toBe("temporary");

      resetChatProcessors();
      expect(() => getChatProcessor("temporary")).toThrowError(AppError);
      expect(getChatProcessor().id).toBe(DEFAULT_CHAT_PROCESSOR_ID);
    });
  });

  describe("DefaultChatProcessor", () => {
    beforeEach(() => {
      resetChatProcessors();
      chatMock.mockReset();
      chatMock.mockResolvedValue("assistant answer");
    });

    afterEach(() => {
      resetChatProcessors();
    });

    it("forwards the tenant and system prompt to AIService.chat", async () => {
      await getChatProcessor().process({
        message: "Hello",
        history: [],
        tenantId: "tenant-1",
        systemPrompt: "Answer in JSON",
      });

      expect(chatMock).toHaveBeenCalledWith(
        "Hello",
        [],
        expect.objectContaining({ tenantId: "tenant-1", systemPrompt: "Answer in JSON" }),
      );
    });

    it("re-applies message and history bounds", async () => {
      const history = Array.from({ length: 60 }, (_, index) => ({
        role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: index === 59 ? "x".repeat(20_000) : `turn-${index}`,
      }));

      await getChatProcessor().process({
        message: "y".repeat(20_000),
        history,
      });

      const [message, sanitizedHistory] = chatMock.mock.calls[0] as [
        string,
        Array<{ role: string; content: string }>,
      ];
      expect(message).toHaveLength(12_000);
      expect(sanitizedHistory).toHaveLength(40);
      expect(sanitizedHistory.at(-1)?.content).toHaveLength(8_000);
      expect(sanitizedHistory.some((turn) => turn.content === "turn-19")).toBe(false);
    });

    it("rejects a blank message", async () => {
      await expect(
        getChatProcessor().process({ message: "   ", history: [] }),
      ).rejects.toMatchObject({ status: 400 });
      expect(chatMock).not.toHaveBeenCalled();
    });

    it("honours an aborted signal", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        getChatProcessor().process({ message: "Hello", history: [] }, controller.signal),
      ).rejects.toMatchObject({ status: 499 });
      expect(chatMock).not.toHaveBeenCalled();
    });
  });
});
