/**
 * @file tests/unit/auth/auth-flow.test.ts
 * @description OAuth state/URL construction and post-auth landing resolution.
 *
 * Features:
 * - google-auth: merged suite preserved verbatim under its stem describe
 * - post-auth-landing: merged suite preserved verbatim under its stem describe
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  generateGithubAuthUrl,
  generateGoogleAuthUrl,
  getGithubOAuthRedirectUri,
  getOAuthRedirectUri,
  googleAuth,
  setCredentials,
  signOAuthState,
  verifyOAuthState,
} from "@src/databases/auth/google-auth";
import { publicEnv } from "@src/stores/global-settings.svelte";
import {
  COLLECTION_BUILDER_PATH,
  DEFAULT_AUTH_LANDING_PATH,
  canOpenCollectionBuilder,
  resolvePostAuthLandingPath,
} from "@utils/auth/post-auth-landing";
import { resolveUserPostAuthLanding } from "@utils/auth/post-auth-landing.server";
import { DEFAULT_ROLE_GRANTS } from "@src/databases/auth/permission-catalog";
import type { Role } from "@src/databases/auth/types";

describe("google-auth", () => {
  const SECRET = "unit-test-oauth-state-secret-0123456789abcdef";

  function setSecrets(values: Record<string, unknown>): void {
    (globalThis as any).privateEnv = values;
  }

  beforeEach(() => {
    (publicEnv as any).HOST_DEV = "http://localhost:5173";
    (publicEnv as any).HOST_PROD = "https://cms.test";
    setSecrets({ JWT_SECRET_KEY: SECRET });
  });

  afterEach(() => {
    (globalThis as any).privateEnv = undefined;
  });

  describe("OAuth redirect URIs", () => {
    it("uses the development host in dev mode", () => {
      expect(getOAuthRedirectUri()).toBe("http://localhost:5173/login/oauth");
      expect(getGithubOAuthRedirectUri()).toBe("http://localhost:5173/login/oauth?provider=github");
    });
  });

  describe("signOAuthState / verifyOAuthState", () => {
    it("round-trips a token", () => {
      const signed = signOAuthState("tenant-token");
      expect(signed).toBeTruthy();
      expect(verifyOAuthState(signed)).toBe("tenant-token");
    });

    it("signs the state with a 64-char lowercase hex HMAC-SHA-256", () => {
      const signed = signOAuthState("tenant-token")!;
      const [, signature] = decodeURIComponent(signed).split(".");

      expect(signature).toMatch(/^[0-9a-f]{64}$/);
    });

    it("returns undefined for empty tokens", () => {
      expect(signOAuthState(null)).toBeUndefined();
      expect(signOAuthState(undefined)).toBeUndefined();
      expect(signOAuthState("")).toBeUndefined();
    });

    it("fails closed when JWT_SECRET_KEY is missing", () => {
      setSecrets({});
      expect(() => signOAuthState("token")).toThrow(/JWT_SECRET_KEY/);
      expect(verifyOAuthState("token.signature")).toBeNull();
    });

    it("rejects tampered signatures", () => {
      const signed = signOAuthState("token-1")!;
      const decoded = decodeURIComponent(signed);
      const [token, signature] = decoded.split(".");
      const flipped = `${signature[0] === "0" ? "1" : "0"}${signature.slice(1)}`;

      expect(verifyOAuthState(`${token}.${flipped}`)).toBeNull();
      expect(verifyOAuthState(`${token}.${signature}`.replace(token, "token-2"))).toBeNull();
    });

    it("rejects malformed state formats", () => {
      expect(verifyOAuthState(null)).toBeNull();
      expect(verifyOAuthState("")).toBeNull();
      expect(verifyOAuthState("no-signature")).toBeNull();
      expect(verifyOAuthState("a.b.c")).toBeNull();
      expect(verifyOAuthState("token.short")).toBeNull();
      expect(verifyOAuthState("%E0%A4%A")).toBeNull();
    });

    it("encodes state so it is safe in a query string", () => {
      const signed = signOAuthState("tenant/a b+c")!;
      expect(signed).not.toContain(" ");
      expect(signed).not.toContain("+");
      expect(verifyOAuthState(signed)).toBe("tenant/a b+c");
    });

    it("round-trips a payload containing dots (split on the last dot only)", () => {
      const signed = signOAuthState("tenant:a.b/c.d")!;
      expect(verifyOAuthState(signed)).toBe("tenant:a.b/c.d");
    });
  });

  describe("GitHub OAuth", () => {
    it("throws when GITHUB_CLIENT_ID is missing", async () => {
      await expect(generateGithubAuthUrl()).rejects.toThrow(/GitHub OAuth is not initialized/);
    });

    it("builds the authorize URL with a signed state", async () => {
      setSecrets({ JWT_SECRET_KEY: SECRET, GITHUB_CLIENT_ID: "github-client" });

      const url = new URL(await generateGithubAuthUrl("tenant-token", "consent", "tenant-1"));
      expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
      expect(url.searchParams.get("client_id")).toBe("github-client");
      expect(url.searchParams.get("redirect_uri")).toBe(
        "http://localhost:5173/login/oauth?provider=github",
      );
      expect(url.searchParams.get("scope")).toBe("user:email");
      expect(verifyOAuthState(url.searchParams.get("state"))).toBe("tenant-token");
    });

    it("uses the no-token sentinel when no state token is supplied", async () => {
      setSecrets({ JWT_SECRET_KEY: SECRET, GITHUB_CLIENT_ID: "github-client" });

      const url = new URL(await generateGithubAuthUrl());
      expect(url.searchParams.get("state")).toBe("no-token");
    });
  });

  describe("Google OAuth", () => {
    it("returns null when credentials are absent", async () => {
      setSecrets({ JWT_SECRET_KEY: SECRET });
      expect(await googleAuth()).toBeNull();
    });

    it("throws when generating a URL without credentials", async () => {
      setSecrets({ JWT_SECRET_KEY: SECRET });
      await expect(generateGoogleAuthUrl("token")).rejects.toThrow(
        /Google OAuth is not initialized/,
      );
    });

    it("builds an authorize URL and accepts credentials", async () => {
      setSecrets({
        JWT_SECRET_KEY: SECRET,
        GOOGLE_CLIENT_ID: "google-client",
        GOOGLE_CLIENT_SECRET: "google-secret",
      });

      const url = new URL(
        await generateGoogleAuthUrl("tenant-token", "select_account", "tenant-1"),
      );
      expect(url.hostname).toBe("accounts.google.com");
      expect(url.searchParams.get("client_id")).toBe("google-client");
      expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:5173/login/oauth");
      expect(url.searchParams.get("prompt")).toBe("select_account");
      expect(url.searchParams.get("access_type")).toBe("offline");
      expect(url.searchParams.get("scope")).toContain("openid");
      expect(verifyOAuthState(url.searchParams.get("state"))).toBe("tenant-token");

      await setCredentials({ access_token: "access-token" });
      const client = await googleAuth();
      expect(client?.credentials.access_token).toBe("access-token");
    });
  });
});

describe("post-auth-landing", () => {
  describe("resolvePostAuthLandingPath", () => {
    it("lands an invited user with the default role on the dashboard", () => {
      expect(resolvePostAuthLandingPath({ role: "user" })).toBe("/dashboard");
    });

    it("never sends a non-builder to the guarded collection builder", () => {
      for (const role of ["user", "editor", "author", "", null, undefined, "guest"]) {
        const path = resolvePostAuthLandingPath({ role: role as string | null | undefined });
        expect(path).not.toBe(COLLECTION_BUILDER_PATH);
        expect(path).toBe(DEFAULT_AUTH_LANDING_PATH);
      }
    });

    it("keeps the builder for admins and developers", () => {
      expect(resolvePostAuthLandingPath({ role: "admin" })).toBe(COLLECTION_BUILDER_PATH);
      expect(resolvePostAuthLandingPath({ role: "ADMIN" })).toBe(COLLECTION_BUILDER_PATH);
      expect(resolvePostAuthLandingPath({ role: "developer" })).toBe(COLLECTION_BUILDER_PATH);
      expect(resolvePostAuthLandingPath({ isAdmin: true, role: "user" })).toBe(
        COLLECTION_BUILDER_PATH,
      );
      expect(resolvePostAuthLandingPath({ role: "editor", canBuildCollections: true })).toBe(
        COLLECTION_BUILDER_PATH,
      );
    });

    it("prefers the first usable collection page for builder-capable callers", () => {
      expect(
        resolvePostAuthLandingPath({ role: "admin", firstCollectionPath: "/collection/posts" }),
      ).toBe("/collection/posts");
    });

    it("ignores unsafe landing targets", () => {
      for (const bad of ["https://evil.example", "//evil.example", "javascript:alert(1)", ""]) {
        expect(resolvePostAuthLandingPath({ role: "admin", firstCollectionPath: bad })).toBe(
          COLLECTION_BUILDER_PATH,
        );
      }
    });

    it("ignores the first collection path for callers who cannot open the builder", () => {
      expect(
        resolvePostAuthLandingPath({ role: "user", firstCollectionPath: "/collection/posts" }),
      ).toBe(DEFAULT_AUTH_LANDING_PATH);
    });
  });

  describe("canOpenCollectionBuilder", () => {
    it("mirrors the page guard: admin flag, builder roles or an explicit capability", () => {
      expect(canOpenCollectionBuilder({ isAdmin: true })).toBe(true);
      expect(canOpenCollectionBuilder({ role: "admin" })).toBe(true);
      expect(canOpenCollectionBuilder({ role: "developer" })).toBe(true);
      expect(canOpenCollectionBuilder({ role: "auditor", canBuildCollections: true })).toBe(true);
      expect(canOpenCollectionBuilder({ role: "auditor" })).toBe(false);
      expect(canOpenCollectionBuilder({})).toBe(false);
    });
  });

  /** Role row shaped like a stored role (id + permission list). */
  function role(id: string, permissions: readonly string[]): Role {
    return { _id: id, name: id, permissions: [...permissions] } as unknown as Role;
  }

  describe("resolveUserPostAuthLanding — one capability input for every auth path", () => {
    it("gives a custom role granted config:collectionbuilder the builder, not the dashboard", () => {
      // 2FA / passkey / sign-up used to pass only role + isAdmin here, so this
      // caller was mis-routed to the dashboard although the builder page opens
      // for their role.
      const path = resolveUserPostAuthLanding(
        { role: "auditor" },
        { roles: [role("auditor", ["collections:read", "config:collectionbuilder"])] },
      );

      expect(path).toBe(COLLECTION_BUILDER_PATH);
    });

    it("uses the same deep landing for that caller as the builder page allows", () => {
      const path = resolveUserPostAuthLanding(
        { role: "auditor" },
        {
          roles: [role("auditor", ["config:collectionbuilder"])],
          firstCollectionPath: "/collection/posts",
        },
      );

      expect(path).toBe("/collection/posts");
    });

    it("keeps a plain custom role on the dashboard", () => {
      const path = resolveUserPostAuthLanding(
        { role: "auditor" },
        { roles: [role("auditor", ["collections:read"])] },
      );

      expect(path).toBe(DEFAULT_AUTH_LANDING_PATH);
    });

    it("matches the seeded roles: editor → dashboard, developer → builder", () => {
      expect(
        resolveUserPostAuthLanding(
          { role: "editor" },
          { roles: [role("editor", DEFAULT_ROLE_GRANTS.editor)] },
        ),
      ).toBe(DEFAULT_AUTH_LANDING_PATH);

      expect(
        resolveUserPostAuthLanding(
          { role: "developer" },
          { roles: [role("developer", DEFAULT_ROLE_GRANTS.developer)] },
        ),
      ).toBe(COLLECTION_BUILDER_PATH);
    });

    it("honours the hook's admin flag and the user's own admin mark", () => {
      expect(resolveUserPostAuthLanding({ role: "editor" }, { isAdmin: true })).toBe(
        COLLECTION_BUILDER_PATH,
      );
      expect(resolveUserPostAuthLanding({ role: "editor", isAdmin: true })).toBe(
        COLLECTION_BUILDER_PATH,
      );
      expect(resolveUserPostAuthLanding({ role: "admin" })).toBe(COLLECTION_BUILDER_PATH);
    });

    it("falls back to the dashboard for an unknown or missing user", () => {
      expect(resolveUserPostAuthLanding(undefined)).toBe(DEFAULT_AUTH_LANDING_PATH);
      expect(resolveUserPostAuthLanding({ role: "no-such-role" }, { roles: [] })).toBe(
        DEFAULT_AUTH_LANDING_PATH,
      );
    });
  });
});
