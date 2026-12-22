/**
 * @file tests/unit/services/token-engine.test.ts
 * @description Tests for token engine
 *
 * Tests:
 * - Simple token replacement
 * - Context handling
 * - Modifier application (including conditional logic)
 * - Restricted user field blocking
 * - Token escaping
 * - Recursive processing
 * - Error handling
 */

import { replaceTokens, TokenRegistry } from "@src/services/token/engine";
import { processTokensInResponse } from "@src/services/token/helper";
import { modifierRegistry } from "@src/services/token/modifiers";
import type { TokenContext } from "@src/services/token/types";

describe("Token System", () => {
  beforeEach(() => {
    // Reset TokenRegistry cache to avoid parallel interference
    TokenRegistry.clearCache();

    // Register some test tokens by calling getTokens with customTokens
    TokenRegistry.getTokens(undefined, undefined, {
      customTokens: [
        {
          token: "test.hello",
          name: "Hello",
          description: "Test hello token",
          category: "system",
          type: "string",
          resolve: () => "Hello World",
        },
        {
          token: "test.user",
          name: "User",
          description: "Test user token",
          category: "user",
          type: "string",
          resolve: (ctx) => ctx?.user?.username || "Guest",
        },
      ],
    });

    // Register a test modifier
    modifierRegistry.set("reverse", (val) => String(val).split("").reverse().join(""));
  });

  it("should replace simple tokens", async () => {
    const result = await replaceTokens("Say {{test.hello}}!", {} as any);
    expect(result).toBe("Say Hello World!");
  });

  it("should handle context", async () => {
    const context = { user: { username: "Alice" } } as any;
    const result = await replaceTokens("Welcome {{test.user}}", context);
    expect(result).toBe("Welcome Alice");
  });

  it("should apply modifiers", async () => {
    const result = await replaceTokens("{{test.hello|reverse}}", {} as any);
    expect(result).toBe("dlroW olleH");
  });

  it("should apply multiple modifiers", async () => {
    const result = await replaceTokens("{{test.hello|reverse|upper}}", {} as any);
    expect(result).toBe("DLROW OLLEH");
  });

  it("should process tokens in objects recursively", async () => {
    const data = {
      message: "Say {{test.hello}}",
      nested: {
        user: "{{test.user}}",
        list: ["Item {{test.hello}}"],
      },
    };

    const context = { user: { username: "Bob" } } as any;
    const processed = (await processTokensInResponse(data, context.user, "en")) as any;

    expect(processed.message).toBe("Say Hello World");
    expect(processed.nested.user).toBe("Bob");
    expect(processed.nested.list[0]).toBe("Item Hello World");
  });

  it("should handle unknown tokens gracefully", async () => {
    const result = await replaceTokens("Unknown: {{test.unknown}}", {} as any);
    expect(result).toBe("Unknown: {{test.unknown}}");
  });

  it("supports conditional logic modifiers", async () => {
    const context: TokenContext = { entry: { title: "Hello", price: 50 } };
    expect(await replaceTokens('{{entry.price | gt(10) | if("Big", "Small")}}', context)).toBe(
      "Big",
    );
  });

  it("blocks restricted user fields", async () => {
    const context: TokenContext = {
      user: {
        _id: "1",
        email: "test@test.com",
        password: "123",
        role: "admin",
        permissions: [],
      } as unknown as TokenContext["user"],
    };
    expect(await replaceTokens("{{user.password}}", context)).toBe("");
  });

  it("supports escaping", async () => {
    expect(await replaceTokens("Use \\{{token}}", {})).toBe("Use {{token}}");
  });
});
