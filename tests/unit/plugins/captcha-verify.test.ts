/**
 * @file tests/unit/plugins/captcha-verify.test.ts
 * @description Decision-table tests for the CAPTCHA verifier and forms gate.
 *
 * ### Features:
 * - missing token / missing secret ⇒ reject without a network call
 * - network error / timeout / thrown exception ⇒ reject (fail-closed)
 * - provider `success: false` / malformed JSON ⇒ reject
 * - provider `success: true` ⇒ accept
 * - `enforceFormCaptcha` no-ops when unconfigured and rejects 400 when enabled
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@utils/egress-guard", () => ({ safeFetch: vi.fn() }));

import { safeFetch } from "@utils/egress-guard";
import { AppError } from "@utils/error-handling";
import {
  enforceFormCaptcha,
  extractCaptchaToken,
  verifyCaptchaToken,
  type CaptchaRuntimeConfig,
} from "@src/plugins/captcha/captcha.server";
import { captchaPlugin } from "@src/plugins/captcha/index";
import { validatePluginSettings } from "@src/plugins/settings-declaration";

const mockSafeFetch = vi.mocked(safeFetch);

const TURNSTILE_CONFIG: CaptchaRuntimeConfig = {
  provider: "turnstile",
  secretKey: "super-secret",
  siteKey: "site-key",
};

describe("captcha settings declaration", () => {
  function declaration() {
    const part = captchaPlugin.parts?.find((entry) => entry.type === "settings");
    if (!part || part.type !== "settings") throw new Error("captcha settings part is missing");
    return part.declaration;
  }

  it("accepts the honeypot-only default", () => {
    expect(validatePluginSettings({ provider: "none" }, declaration())).toEqual([]);
  });

  it("rejects a provider with no keys instead of breaking every public form", () => {
    const issues = validatePluginSettings({ provider: "turnstile" }, declaration());
    expect(issues.map((issue) => issue.field)).toEqual(
      expect.arrayContaining(["siteKey", "secretKey"]),
    );
  });

  it("accepts a provider once both keys are present", () => {
    expect(
      validatePluginSettings(
        { provider: "hcaptcha", siteKey: "site-key", secretKey: "secret" },
        declaration(),
      ),
    ).toEqual([]);
  });
});

describe("verifyCaptchaToken", () => {
  beforeEach(() => {
    mockSafeFetch.mockReset();
  });

  it("rejects a missing token without calling the network", async () => {
    const result = await verifyCaptchaToken({
      provider: "turnstile",
      secretKey: "super-secret",
      token: "   ",
    });

    expect(result).toEqual({ success: false, error: "missing-token" });
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it("rejects a missing secret (misconfiguration fails closed)", async () => {
    const result = await verifyCaptchaToken({
      provider: "turnstile",
      secretKey: "",
      token: "token",
    });

    expect(result).toEqual({ success: false, error: "missing-secret" });
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it("rejects on a network error", async () => {
    mockSafeFetch.mockResolvedValue({
      success: false,
      error: "Request timed out after 5000ms or was aborted",
    });

    const result = await verifyCaptchaToken({
      provider: "hcaptcha",
      secretKey: "super-secret",
      token: "token",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
  });

  it("rejects when the egress layer throws", async () => {
    mockSafeFetch.mockRejectedValue(new Error("socket hung up"));

    const result = await verifyCaptchaToken({
      provider: "turnstile",
      secretKey: "super-secret",
      token: "token",
    });

    expect(result).toEqual({ success: false, error: "network-error" });
  });

  it("rejects when the provider answers success: false", async () => {
    mockSafeFetch.mockResolvedValue({
      success: true,
      status: 200,
      body: JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }),
    });

    const result = await verifyCaptchaToken({
      provider: "turnstile",
      secretKey: "super-secret",
      token: "token",
    });

    expect(result).toEqual({ success: false, error: "verification-failed" });
  });

  it("rejects a malformed provider body", async () => {
    mockSafeFetch.mockResolvedValue({ success: true, status: 200, body: "<html>" });

    const result = await verifyCaptchaToken({
      provider: "turnstile",
      secretKey: "super-secret",
      token: "token",
    });

    expect(result).toEqual({ success: false, error: "invalid-response" });
  });

  it("accepts a valid token and posts secret + response with the 5s budget", async () => {
    mockSafeFetch.mockResolvedValue({
      success: true,
      status: 200,
      body: JSON.stringify({ success: true }),
    });

    const result = await verifyCaptchaToken({
      provider: "turnstile",
      secretKey: "super-secret",
      token: "  valid-token  ",
      remoteIp: "203.0.113.7",
    });

    expect(result).toEqual({ success: true });

    const [url, options] = mockSafeFetch.mock.calls[0];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(options).toMatchObject({
      method: "POST",
      timeoutMs: 5000,
      allowedHosts: ["challenges.cloudflare.com"],
    });

    const payload = new URLSearchParams(String(options?.body));
    expect(payload.get("secret")).toBe("super-secret");
    expect(payload.get("response")).toBe("valid-token");
    expect(payload.get("remoteip")).toBe("203.0.113.7");
  });
});

describe("extractCaptchaToken", () => {
  it("accepts Turnstile, hCaptcha, and generic field names", () => {
    expect(extractCaptchaToken({ "cf-turnstile-response": "a" })).toBe("a");
    expect(extractCaptchaToken({ "h-captcha-response": "b" })).toBe("b");
    expect(extractCaptchaToken({ captchaToken: "c" })).toBe("c");
  });

  it("ignores empty and non-string values", () => {
    expect(extractCaptchaToken({ captchaToken: "   " })).toBe("");
    expect(extractCaptchaToken({ captchaToken: 42 })).toBe("");
    expect(extractCaptchaToken({})).toBe("");
  });
});

describe("enforceFormCaptcha", () => {
  beforeEach(() => {
    mockSafeFetch.mockReset();
  });

  it("does nothing when the plugin is not configured", async () => {
    const verify = vi.fn();

    await expect(
      enforceFormCaptcha({ tenantId: "t1", body: {} }, { resolveConfig: async () => null, verify }),
    ).resolves.toBeUndefined();

    expect(verify).not.toHaveBeenCalled();
  });

  it("rejects a missing token with a 400 when enabled", async () => {
    await expect(
      enforceFormCaptcha(
        { tenantId: "t1", body: {} },
        { resolveConfig: async () => TURNSTILE_CONFIG },
      ),
    ).rejects.toMatchObject({ status: 400, code: "CAPTCHA_FAILED" });
  });

  it("rejects a failed verification with a 400", async () => {
    const verify = vi.fn().mockResolvedValue({ success: false, error: "verification-failed" });

    await expect(
      enforceFormCaptcha(
        { tenantId: "t1", body: { captchaToken: "bad" } },
        { resolveConfig: async () => TURNSTILE_CONFIG, verify },
      ),
    ).rejects.toBeInstanceOf(AppError);
  });

  it("accepts a valid token extracted from the body", async () => {
    const verify = vi.fn().mockResolvedValue({ success: true });

    await expect(
      enforceFormCaptcha(
        { tenantId: "t1", body: { "cf-turnstile-response": "good" }, remoteIp: "203.0.113.7" },
        { resolveConfig: async () => TURNSTILE_CONFIG, verify },
      ),
    ).resolves.toBeUndefined();

    expect(verify).toHaveBeenCalledWith(
      {
        provider: "turnstile",
        secretKey: "super-secret",
        token: "good",
        remoteIp: "203.0.113.7",
      },
      { fetchImpl: undefined },
    );
  });
});
