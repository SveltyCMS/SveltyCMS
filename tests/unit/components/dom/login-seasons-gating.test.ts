/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/login-seasons-gating.test.ts
 * @description Seasonal decorations belong to the login chooser only. The overlay
 * must never render inside the Sign in or Sign up panes — even when a season is
 * forced through `?season=<key>`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LoginPage from "@src/routes/login/+page.svelte";
import { login_new_year } from "@src/paraglide/messages";
import { page } from "$app/state";
import { renderPage, settle } from "./render";

const baseData = {
  hasAdminUser: true,
  returningUser: false,
  demoMode: false,
  showDatabaseError: false,
  canReset: false,
  firstCollectionPath: "",
  showGoogleOAuth: false,
  showGithubOAuth: false,
  isOpenSignup: false,
  ssoProviders: [],
  hasExistingOAuthUsers: false,
};

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ success: true, data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("Login page — seasonal overlay gating", () => {
  beforeEach(() => {
    Object.assign(page.data, baseData);
    window.history.replaceState({}, "", "/login?season=newyear");
    stubFetch();
  });

  it("renders the seasonal overlay on the chooser", async () => {
    const rendered = renderPage(LoginPage, { ...baseData });

    try {
      await settle();
      await vi.waitFor(() => {
        expect(rendered.target.querySelector(".confetti-holder")).not.toBeNull();
      });
      expect(rendered.target.textContent).toContain(login_new_year());
    } finally {
      rendered.cleanup();
    }
  });

  it("does not render the overlay inside the Sign In pane", async () => {
    const rendered = renderPage(LoginPage, { ...baseData, returningUser: true });

    try {
      await settle();
      await vi.waitFor(() => {
        expect(rendered.target.querySelector("#signin-form")).not.toBeNull();
      });
      expect(rendered.target.querySelector(".confetti-holder")).toBeNull();
      expect(rendered.target.textContent).not.toContain(login_new_year());
    } finally {
      rendered.cleanup();
    }
  });

  it("does not render the overlay inside the Sign Up pane", async () => {
    const rendered = renderPage(LoginPage, {
      ...baseData,
      isInviteFlow: true,
      token: "invite-token-123",
      invitedEmail: "invitee@example.com",
    });

    try {
      await settle();
      await vi.waitFor(() => {
        expect(rendered.target.querySelector("#usernamesignUp")).not.toBeNull();
      });
      expect(rendered.target.querySelector(".confetti-holder")).toBeNull();
      expect(rendered.target.textContent).not.toContain(login_new_year());
    } finally {
      rendered.cleanup();
    }
  });
});
