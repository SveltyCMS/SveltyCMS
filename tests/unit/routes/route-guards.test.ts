/**
 * @file tests/unit/routes/route-guards.test.ts
 * @description Behavioral guard assertions for auth, setup, and account routes.
 *
 * Covers the route-guard gaps the per-loader tests left open:
 * - unauthenticated access to protected page helpers redirects to `/login`
 * - wrong-role access to admin-gated page helpers returns 403
 * - the `(site)/account` layout redirects anonymous visitors and admits customers
 * - `/login`, `/setup`, `/login/oauth`, and `/share/*` stay anonymously reachable
 *
 * ### Features:
 * - Real `getAuthenticatedUser` / `requireAdminPage` guards (no mocked guards)
 * - Real `(site)/account/+layout.server` load with minimal event doubles
 * - Public/bootstrap route classification checks without a running server
 */

import { describe, expect, it } from "vitest";
import { getAuthenticatedUser, requireAdminPage } from "@utils/page-guards.server";
import { isBootstrapRoute, isPublicRoute } from "@utils/hook-utils";
import { load as loadAccountLayout } from "../../../src/routes/(site)/account/+layout.server";

type AccountLayoutEvent = Parameters<typeof loadAccountLayout>[0];

function makeAccountEvent(pathname: string, user: unknown): AccountLayoutEvent {
  return {
    locals: { user },
    url: new URL(`http://localhost${pathname}`),
  } as unknown as AccountLayoutEvent;
}

function thrownBy(fn: () => unknown): Record<string, unknown> {
  try {
    fn();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error("expected the guard to throw");
}

async function rejectionOf(fn: () => unknown): Promise<Record<string, unknown>> {
  try {
    await fn();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error("expected the guard to reject");
}

const EDITOR_USER = {
  _id: "editor-1",
  email: "editor@example.com",
  role: "editor",
};

const ADMIN_USER = {
  _id: "admin-1",
  email: "admin@example.com",
  role: "admin",
};

describe("page guards", () => {
  it("redirects an unauthenticated visitor to /login", () => {
    const error = thrownBy(() =>
      getAuthenticatedUser({ user: undefined } as unknown as App.Locals),
    );
    expect(error).toMatchObject({ status: 302, location: "/login" });
  });

  it("preserves the requested path when redirecting to /login", () => {
    const error = thrownBy(() =>
      getAuthenticatedUser({ user: undefined } as unknown as App.Locals, "/config/queue"),
    );
    expect(error).toMatchObject({
      status: 302,
      location: "/login?redirect=%2Fconfig%2Fqueue",
    });
  });

  it("redirects unauthenticated /config/migration to /login with the return path", () => {
    const error = thrownBy(() =>
      getAuthenticatedUser({ user: undefined } as unknown as App.Locals, "/config/migration"),
    );
    expect(error).toMatchObject({
      status: 302,
      location: "/login?redirect=%2Fconfig%2Fmigration",
    });
  });

  it("returns a 403 for an authenticated non-admin on an admin-gated page", () => {
    const error = thrownBy(() =>
      requireAdminPage({ user: EDITOR_USER, isAdmin: false } as unknown as App.Locals, "workflows"),
    );
    expect(error).toMatchObject({ status: 403 });
  });

  it("redirects an anonymous visitor before the admin check", () => {
    const error = thrownBy(() =>
      requireAdminPage({ user: undefined, isAdmin: false } as unknown as App.Locals, "queue"),
    );
    expect(error).toMatchObject({ status: 302, location: "/login" });
  });

  it("admits an admin user on an admin-gated page", () => {
    expect(
      requireAdminPage({ user: ADMIN_USER, isAdmin: true } as unknown as App.Locals, "queue"),
    ).toBe(ADMIN_USER);
  });
});

describe("(site)/account layout guard", () => {
  it("redirects an anonymous visitor to /login with the account return path", async () => {
    const error = await rejectionOf(() =>
      loadAccountLayout(makeAccountEvent("/account/orders", null)),
    );
    expect(error).toMatchObject({
      status: 302,
      location: "/login?redirect=%2Faccount%2Forders",
    });
  });

  it("treats an anonymous guest session as unauthenticated", async () => {
    const error = await rejectionOf(() =>
      loadAccountLayout(
        makeAccountEvent("/account/addresses", { _id: "guest-1", isAnonymous: true }),
      ),
    );
    expect(error).toMatchObject({
      status: 302,
      location: "/login?redirect=%2Faccount%2Faddresses",
    });
  });

  it("returns the customer contract for a signed-in account", async () => {
    const result = await loadAccountLayout(
      makeAccountEvent("/account/orders", {
        _id: "customer-1",
        email: "customer@example.com",
        emailVerified: true,
      }),
    );
    expect(result).toEqual({
      customerId: "customer-1",
      email: "customer@example.com",
      emailVerified: true,
    });
  });
});

describe("auth, setup, and public route classification", () => {
  it("keeps the login, OAuth, setup, and share routes anonymously reachable", () => {
    expect(isPublicRoute("/login", false)).toBe(true);
    expect(isPublicRoute("/setup", false)).toBe(true);
    expect(isBootstrapRoute("/login/oauth")).toBe(true);
    expect(isBootstrapRoute("/setup")).toBe(true);
    expect(isPublicRoute("/share/share-token-abc", false)).toBe(true);
  });

  it("keeps admin routes off the public surface", () => {
    expect(isPublicRoute("/dashboard", false)).toBe(false);
    expect(isPublicRoute("/config/queue", false)).toBe(false);
    expect(isPublicRoute("/user", false)).toBe(false);
    expect(isBootstrapRoute("/dashboard")).toBe(false);
    expect(isBootstrapRoute("/config/queue")).toBe(false);
  });
});
