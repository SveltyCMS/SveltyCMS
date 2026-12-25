/**
 * @file tests/unit/auth/sessions/session-contracts.test.ts
 * @description Session cookie origin/secure contracts and credential-free session snapshots/anomaly risk.
 *
 * Features:
 * - session-cookies: merged suite preserved verbatim under its stem describe
 * - session-user: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  SESSION_COOKIE_NAME,
  isSecureCookieContext,
  getSessionCookieName,
} from "@src/databases/auth/constants";
import { readSessionCookie } from "@src/utils/security/session-cookie";
import { InMemorySessionManager } from "@src/databases/auth/session-manager";
import {
  decideSessionRisk,
  evaluateSessionAnomaly,
  toSafeSessionUser,
} from "@src/databases/auth/session-user";
import type { User } from "@src/databases/auth/types";

describe("session-cookies", () => {
  function withEnv(patch: Record<string, string | undefined>, fn: () => void) {
    const keys = Object.keys(patch);
    const prior: Record<string, string | undefined> = {};
    for (const k of keys) {
      prior[k] = process.env[k];
      const v = patch[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fn();
    } finally {
      for (const k of keys) {
        if (prior[k] === undefined) delete process.env[k];
        else process.env[k] = prior[k];
      }
    }
  }

  describe("isSecureCookieContext", () => {
    beforeEach(() => {
      delete process.env.TEST_MODE;
      process.env.NODE_ENV = "development";
    });

    afterEach(() => {
      delete process.env.TEST_MODE;
      process.env.NODE_ENV = "development";
    });

    it("treats https as secure regardless of host", () => {
      expect(isSecureCookieContext("https:", "example.com")).toBe(true);
      expect(isSecureCookieContext("https:", "127.0.0.1")).toBe(true);
    });

    it("never forces Secure cookies on loopback over http (CI / E2E)", () => {
      withEnv({ NODE_ENV: "production", TEST_MODE: undefined }, () => {
        for (const host of ["localhost", "127.0.0.1", "::1", "[::1]", "app.localhost"]) {
          expect(isSecureCookieContext("http:", host), host).toBe(false);
        }
      });
    });

    it("respects forceInsecure even on https", () => {
      expect(isSecureCookieContext("https:", "example.com", { forceInsecure: true })).toBe(false);
    });

    it("stays secure on http + a stray TEST_MODE in production", () => {
      withEnv({ TEST_MODE: "true", NODE_ENV: "production", TEST_API_SECRET: undefined }, () => {
        expect(isSecureCookieContext("http:", "cms.internal")).toBe(true);
      });
    });

    it("is insecure on http + TEST_MODE when the production harness secret is present", () => {
      withEnv(
        { TEST_MODE: "true", NODE_ENV: "production", TEST_API_SECRET: "unit-test-secret" },
        () => {
          expect(isSecureCookieContext("http:", "cms.internal")).toBe(false);
        },
      );
    });

    it("is secure on http production non-loopback without TEST_MODE", () => {
      withEnv({ NODE_ENV: "production", TEST_MODE: undefined }, () => {
        expect(isSecureCookieContext("http:", "cms.example.com")).toBe(true);
      });
    });

    it("is insecure in non-production on plain http", () => {
      withEnv({ NODE_ENV: "development" }, () => {
        expect(isSecureCookieContext("http:", "cms.example.com")).toBe(false);
      });
    });
  });

  describe("getSessionCookieName", () => {
    it("uses raw name for insecure contexts", () => {
      expect(getSessionCookieName(false)).toBe(SESSION_COOKIE_NAME);
      expect(getSessionCookieName(false)).toBe("auth_sessions");
    });

    it("uses __Host- prefix for secure contexts (RFC 6265bis)", () => {
      expect(getSessionCookieName(true)).toBe(`__Host-${SESSION_COOKIE_NAME}`);
    });
  });

  describe("readSessionCookie", () => {
    it("on insecure: prefers plain name, accepts secure leftovers", () => {
      const cookies = {
        get: (name: string) =>
          (
            {
              auth_sessions: "plain",
              "__Host-auth_sessions": "host",
              "__Secure-auth_sessions": "secure",
            } as Record<string, string>
          )[name],
      };
      expect(readSessionCookie(cookies, false)).toBe("plain");
    });

    it("on insecure: falls back to host/secure leftovers when plain missing", () => {
      const cookies = {
        get: (name: string) =>
          (
            {
              "__Host-auth_sessions": "host-only",
            } as Record<string, string>
          )[name],
      };
      expect(readSessionCookie(cookies, false)).toBe("host-only");
    });

    it("on secure: prefers __Host- then plain then __Secure-", () => {
      const cookies = {
        get: (name: string) =>
          (
            {
              auth_sessions: "plain",
              "__Host-auth_sessions": "host",
              "__Secure-auth_sessions": "secure",
            } as Record<string, string>
          )[name],
      };
      expect(readSessionCookie(cookies, true)).toBe("host");
    });

    it("on secure: ignores plain and __Secure- cookies (subdomain cookie tossing)", () => {
      const plainOnly = {
        get: (name: string) =>
          (
            { auth_sessions: "plain", "__Secure-auth_sessions": "secure" } as Record<string, string>
          )[name],
      };
      expect(readSessionCookie(plainOnly, true)).toBeUndefined();
    });

    it("returns undefined when no session cookie present", () => {
      expect(readSessionCookie({ get: () => undefined }, false)).toBeUndefined();
      expect(readSessionCookie({ get: () => undefined }, true)).toBeUndefined();
    });
  });

  describe("cookie origin binding (Playwright / E2E contract)", () => {
    /**
     * Playwright url-cookies without :port bind to :80 and never reach 4173/5173.
     * This pure contract documents the required origin form for helpers.
     */
    function cookieOrigin(protocol: "http" | "https", hostWithPort: string): string {
      return `${protocol}://${hostWithPort}`;
    }

    it("includes port for CI preview and local dev", () => {
      expect(cookieOrigin("http", "127.0.0.1:4173")).toBe("http://127.0.0.1:4173");
      expect(cookieOrigin("http", "127.0.0.1:5173")).toBe("http://127.0.0.1:5173");
    });

    it("rejects hostname-only origins as insufficient for non-default ports", () => {
      const bad = "http://127.0.0.1";
      const good = cookieOrigin("http", "127.0.0.1:4173");
      expect(new URL(bad).port).toBe("");
      expect(new URL(good).port).toBe("4173");
    });
  });
});

describe("session-user", () => {
  function credentialCarryingUser(): User {
    return {
      _id: "user-1",
      email: "test@test.com",
      role: "admin",
      permissions: ["dashboard:read"],
      tenantId: "t1",
      password: "$argon2id$v=19$m=65536,fake-hash",
      totpSecret: "v1:encrypted-envelope",
      backupCodes: ["hashed-code-1", "hashed-code-2"],
      resetToken: "reset-secret-token",
      googleRefreshToken: "refresh-secret-token",
      twoFactorTrustedDevices: ["fp-1", "fp-2"],
    } as unknown as User;
  }

  describe("toSafeSessionUser", () => {
    it("returns the original reference when no sensitive fields are present (zero allocation)", () => {
      const user = {
        _id: "user-1",
        email: "a@b.com",
        role: "editor",
        permissions: ["content:read"],
      } as unknown as User;
      expect(toSafeSessionUser(user)).toBe(user);
    });

    it("strips every credential field but keeps identity, role, and permissions", () => {
      const user = credentialCarryingUser();
      const safe = toSafeSessionUser(user);
      expect(safe.password).toBeUndefined();
      expect(safe.totpSecret).toBeUndefined();
      expect(safe.backupCodes).toBeUndefined();
      expect(safe.resetToken).toBeUndefined();
      expect(safe.googleRefreshToken).toBeUndefined();
      expect(safe.twoFactorTrustedDevices).toBeUndefined();
      // Non-sensitive data survives
      expect(safe.email).toBe("test@test.com");
      expect(safe.role).toBe("admin");
      expect(safe.permissions).toEqual(["dashboard:read"]);
      expect(safe.tenantId).toBe("t1");
      // The original object is never mutated
      expect(user.password).toBe("$argon2id$v=19$m=65536,fake-hash");
    });

    it("passes null through untouched", () => {
      expect(toSafeSessionUser(null as unknown as User)).toBeNull();
    });
  });

  describe("InMemorySessionManager credential hygiene", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("never retains credential material after set()", async () => {
      const store = new InMemorySessionManager();
      const user = credentialCarryingUser();
      await store.set("sess-1", user, new Date(Date.now() + 3600_000).toISOString() as any);

      const stored = await store.get("sess-1");
      expect(stored).not.toBeNull();
      expect((stored as User).password).toBeUndefined();
      expect((stored as User).totpSecret).toBeUndefined();
      expect((stored as User).backupCodes).toBeUndefined();
      expect((stored as User).email).toBe("test@test.com");
      expect((stored as User).role).toBe("admin");
    });
  });

  describe("evaluateSessionAnomaly", () => {
    it("flags nothing when no stored context exists (legacy sessions)", () => {
      const drift = evaluateSessionAnomaly({
        currentIp: "1.2.3.4",
        currentUserAgent: "UA-X",
      });
      expect(drift).toEqual({ ipChanged: false, userAgentChanged: false });
    });

    it("flags nothing when contexts match", () => {
      const drift = evaluateSessionAnomaly({
        currentIp: "1.2.3.4",
        currentUserAgent: "UA-X",
        storedIp: "1.2.3.4",
        storedUserAgent: "UA-X",
      });
      expect(drift).toEqual({ ipChanged: false, userAgentChanged: false });
    });

    it("flags an IP change", () => {
      const drift = evaluateSessionAnomaly({
        currentIp: "9.9.9.9",
        currentUserAgent: "UA-X",
        storedIp: "1.2.3.4",
        storedUserAgent: "UA-X",
      });
      expect(drift.ipChanged).toBe(true);
      expect(drift.userAgentChanged).toBe(false);
    });

    it("flags a user-agent change", () => {
      const drift = evaluateSessionAnomaly({
        currentIp: "1.2.3.4",
        currentUserAgent: "UA-Y",
        storedIp: "1.2.3.4",
        storedUserAgent: "UA-X",
      });
      expect(drift.ipChanged).toBe(false);
      expect(drift.userAgentChanged).toBe(true);
    });

    it("normalizes case and whitespace", () => {
      const drift = evaluateSessionAnomaly({
        currentIp: "  1.2.3.4 ",
        currentUserAgent: "ua-x",
        storedIp: "1.2.3.4",
        storedUserAgent: "UA-X",
      });
      expect(drift).toEqual({ ipChanged: false, userAgentChanged: false });
    });

    it("ignores empty current values (device capture unavailable)", () => {
      const drift = evaluateSessionAnomaly({
        currentIp: "",
        currentUserAgent: null,
        storedIp: "1.2.3.4",
        storedUserAgent: "UA-X",
      });
      expect(drift).toEqual({ ipChanged: false, userAgentChanged: false });
    });
  });

  describe("decideSessionRisk", () => {
    it("allows a session with no drift", () => {
      expect(decideSessionRisk({ ipChanged: false, userAgentChanged: false })).toBe("allow");
    });

    it("logs an IP change and leaves the session able to mutate", () => {
      expect(decideSessionRisk({ ipChanged: true, userAgentChanged: false })).toBe("log");
    });

    it("steps up when the user-agent changes, including when the IP also changed", () => {
      expect(decideSessionRisk({ ipChanged: false, userAgentChanged: true })).toBe("step-up");
      expect(decideSessionRisk({ ipChanged: true, userAgentChanged: true })).toBe("step-up");
    });
  });
});
