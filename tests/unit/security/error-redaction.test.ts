/**
 * @file tests/unit/security/error-redaction.test.ts
 * @description Unit tests for `redactErrorMessage`, the audit-log error channel.
 */

import { describe, expect, it } from "vitest";
import { ERROR_MESSAGE_MAX_LENGTH, redactErrorMessage } from "@utils/security/error-redaction";

describe("redactErrorMessage", () => {
  it("strips the credentials out of a database URI", () => {
    const out = redactErrorMessage(
      "connect failed: postgres://cms:hunter2@db.internal:5432/svelty",
    );
    expect(out).toContain("postgres://***@db.internal:5432/svelty");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("cms:");
  });

  it("redacts a token query parameter and keeps the rest of the URL", () => {
    const out = redactErrorMessage(
      "GET https://api.example.com/v1/items?token=abc123&page=2 failed",
    );
    expect(out).toContain("token=***");
    expect(out).toContain("page=2");
    expect(out).not.toContain("abc123");
  });

  it("redacts an apikey parameter", () => {
    const out = redactErrorMessage("upstream rejected ?apikey=live_key_998877 (tenant acme)");
    expect(out).toContain("apikey=***");
    expect(out).not.toContain("live_key_998877");
  });

  it("redacts a Bearer token", () => {
    const out = redactErrorMessage("Authorization: Bearer abcdef1234567890 rejected by upstream");
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("Bearer abcdef1234567890");
    expect(out).not.toContain("abcdef1234567890");
  });

  it("redacts sk- style API keys", () => {
    const out = redactErrorMessage("Incorrect API key provided: sk-proj-AAAAAAAAAAAAAAAAAAAA");
    expect(out).not.toContain("sk-proj-AAAAAAAAAAAAAAAAAAAA");
    expect(out).toContain("[REDACTED]");
  });

  it("redacts GitHub tokens", () => {
    const out = redactErrorMessage(
      "fatal: authentication failed for token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
    );
    expect(out).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
    expect(out).toContain("[REDACTED]");
  });

  it("caps long messages at the documented length with an ellipsis", () => {
    const out = redactErrorMessage("x".repeat(ERROR_MESSAGE_MAX_LENGTH * 3));
    expect(out.length).toBe(ERROR_MESSAGE_MAX_LENGTH);
    expect(out.endsWith("…")).toBe(true);
  });

  it("leaves a plain message unchanged and is idempotent", () => {
    const plain = "Collection Articles not found";
    expect(redactErrorMessage(plain)).toBe(plain);

    const once = redactErrorMessage("connect failed: postgres://cms:hunter2@db.internal/svelty");
    expect(redactErrorMessage(once)).toBe(once);
  });
});
