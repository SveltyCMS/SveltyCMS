/**
 * @file tests/unit/services/ai-service-ollama-egress.test.ts
 * @description Guarded fetch injected into the Ollama client for private/LAN model hosts.
 *
 * Features:
 * - routes Ollama requests through validateEgressUrl + safeFetch with allowHttp/allowPrivate
 * - rejects blocked and redirecting responses instead of forwarding them
 * - reconstructs a fetch-compatible Response from the safeFetch payload
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  capturedFetch: null as
    | null
    | ((input: URL | RequestInfo, init?: RequestInit) => Promise<Response>),
  chatMock: vi.fn(),
  generateMock: vi.fn(),
  safeFetchMock: vi.fn(),
  validateEgressUrlMock: vi.fn(),
  getPrivateSettingMock: vi.fn(),
}));

vi.mock("@utils/egress-guard", () => ({
  safeFetch: h.safeFetchMock,
  validateEgressUrl: h.validateEgressUrlMock,
}));

vi.mock("ollama", () => {
  class Ollama {
    chat = h.chatMock;
    generate = h.generateMock;

    constructor(options?: { fetch?: typeof h.capturedFetch }) {
      if (options?.fetch) h.capturedFetch = options.fetch;
    }
  }

  return {
    Ollama,
    default: { chat: h.chatMock, generate: h.generateMock },
  };
});

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSetting: h.getPrivateSettingMock,
}));

vi.mock("@src/services/core/version-service", () => ({
  readLocalVersion: () => "test",
}));

vi.mock("@utils/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
  },
}));

import { AIService } from "@src/services/core/ai-service";

const OLLAMA_URL = "http://127.0.0.1:11434";

describe("AIService Ollama guarded fetch", () => {
  let service: AIService;

  beforeEach(() => {
    h.capturedFetch = null;
    h.chatMock.mockReset();
    h.generateMock.mockReset();
    h.safeFetchMock.mockReset();
    h.validateEgressUrlMock.mockReset();
    h.validateEgressUrlMock.mockImplementation(async (url: string) => new URL(url));
    h.getPrivateSettingMock.mockReset();
    h.getPrivateSettingMock.mockImplementation(async (key: unknown) => {
      if (key === "OLLAMA_URL") return OLLAMA_URL;
      if (key === "AI_MODEL_CHAT") return "test-model";
      return "";
    });
    h.chatMock.mockResolvedValue({
      message: { role: "assistant", content: "ok" },
      prompt_eval_count: 1,
      eval_count: 1,
    });
    service = new AIService();
  });

  async function captureGuardedFetch() {
    await service.process("Summarize", "hello");
    expect(h.capturedFetch).toBeTypeOf("function");
    return h.capturedFetch!;
  }

  it("validates each request and returns a Response built from safeFetch", async () => {
    const guardedFetch = await captureGuardedFetch();
    h.safeFetchMock.mockResolvedValue({
      success: true,
      status: 200,
      body: '{"ok":true}',
      bodyBytes: new Uint8Array([123, 125]),
      headers: { "content-type": "application/json" },
    });

    const response = await guardedFetch(new URL(`${OLLAMA_URL}/api/chat`), {
      method: "POST",
      body: "{}",
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("{}");
    expect(h.validateEgressUrlMock).toHaveBeenCalledWith(`${OLLAMA_URL}/api/chat`, {
      allowHttp: true,
      allowPrivate: true,
    });
    expect(h.safeFetchMock).toHaveBeenCalledWith(
      `${OLLAMA_URL}/api/chat`,
      expect.objectContaining({
        method: "POST",
        allowHttp: true,
        allowPrivate: true,
        maxRedirects: 0,
      }),
    );
  });

  it("rejects a response blocked by the egress guard with no HTTP status", async () => {
    const guardedFetch = await captureGuardedFetch();
    h.safeFetchMock.mockResolvedValue({ success: false, error: "blocked by policy", headers: {} });

    await expect(guardedFetch(`${OLLAMA_URL}/api/chat`)).rejects.toThrow("blocked by policy");

    h.safeFetchMock.mockResolvedValue({ success: false, headers: {} });
    await expect(guardedFetch(`${OLLAMA_URL}/api/chat`)).rejects.toThrow(
      "Ollama request blocked by the egress guard",
    );
  });

  it("rejects redirects returned by the guarded fetch", async () => {
    const guardedFetch = await captureGuardedFetch();
    h.safeFetchMock.mockResolvedValue({ success: false, status: 302, headers: {} });

    await expect(guardedFetch(`${OLLAMA_URL}/api/chat`)).rejects.toThrow(
      "Ollama redirect blocked by the egress guard",
    );
  });
});
