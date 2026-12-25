/**
 * @file tests/e2e/auth.setup.ts
 * @description Authentication setup for Playwright E2E tests
 *
 * Uses deterministic test API (no UI-based login) for reliable storage state generation.
 * The seed and login endpoints return set-cookie headers that are applied directly
 * to the browser context, eliminating UI flakiness.
 */

import { test as setup, expect, type APIResponse, type Page } from "@playwright/test";
import { join } from "node:path";
import { ADMIN_CREDENTIALS, EDITOR_CREDENTIALS } from "./helpers/auth";
import { TEST_API_HEADERS } from "./helpers/api";
import { applySessionCookie } from "./helpers/test-auth";
import { E2E_AUTH_DIR } from "./harness-paths";

const ADMIN_AUTH_FILE = join(E2E_AUTH_DIR, "admin.json");
const EDITOR_AUTH_FILE = join(E2E_AUTH_DIR, "editor.json");

/**
 * Extract session cookie from response and apply it to the current context.
 * Prefer applySessionCookie (headersArray + x-test-session-id fallback + port-aware URL).
 * Hard-fail if no session can be established — soft-saving empty state poisons all chromium shards.
 */
async function extractAndSaveSession(
  page: Page,
  response: APIResponse,
  outputPath: string,
  credentials: { email: string; password: string } = ADMIN_CREDENTIALS,
) {
  let sessionEstablished = await applySessionCookie(page, response);

  // page.request also stores Set-Cookie in the shared jar — verify via cookie list
  if (!sessionEstablished) {
    const cookies = await page.context().cookies();
    sessionEstablished = cookies.some(
      (c: { name: string }) =>
        c.name === "auth_sessions" ||
        c.name === "__Host-auth_sessions" ||
        c.name === "__Secure-auth_sessions",
    );
  }

  // Fallback: seed succeeded but no cookie returned — navigate once
  if (!sessionEstablished) {
    console.log("[Setup] No session cookie yet — navigating to establish session...");
    try {
      await page.goto("/", { waitUntil: "domcontentloaded", timeout: 15_000 });
      const currentUrl = page.url();
      if (!currentUrl.includes("/login") && !currentUrl.includes("/setup")) {
        sessionEstablished = true;
      } else {
        console.log("[Setup] Session not established via navigation — will attempt direct login");
      }
    } catch (navErr) {
      console.log("[Setup] Navigation failed:", navErr);
    }
  }

  // If all session checks fail, attempt direct login via test API
  if (!sessionEstablished) {
    console.log("[Setup] Attempting direct test API login fallback...");
    try {
      const loginResp = await page.request.post("/api/testing", {
        headers: TEST_API_HEADERS,
        data: {
          action: "login",
          email: credentials.email,
          password: credentials.password,
        },
      });
      if (loginResp.status() === 200) {
        const body = await loginResp.json();
        if (body.success) {
          sessionEstablished = await applySessionCookie(page, loginResp);
          if (sessionEstablished) {
            console.log("[Setup] Direct login fallback succeeded");
          }
        }
      }
    } catch (fallbackErr) {
      console.log("[Setup] Direct login fallback also failed:", fallbackErr);
    }
  }

  // Fail closed: empty storageState causes every chromium test to fail with missing page-title
  if (!sessionEstablished) {
    const jar = await page.context().cookies();
    throw new Error(
      `[Setup] Failed to establish session for ${outputPath}. ` +
        `Cookies in jar: ${jar.map((c: { name: string }) => c.name).join(", ") || "(none)"}. ` +
        `Ensure /api/testing login returns Set-Cookie or x-test-session-id ` +
        `(build with COMPILE_ALL_ADAPTERS=true for production preview).`,
    );
  }

  await page.context().storageState({ path: outputPath });
  console.log(
    `[Setup] Storage state saved to ${outputPath} (sessionEstablished=${sessionEstablished})`,
  );
}

setup.describe("E2E Role-Based Setup", () => {
  setup("authenticate as admin", async ({ page }) => {
    // 1. Reset Database for a clean slate
    console.log("[Setup] Resetting database via Testing API...");
    const resetResponse = await page.request.post("/api/testing", {
      headers: TEST_API_HEADERS,
      data: { action: "reset" },
    });
    expect(resetResponse.status()).toBe(200);

    // 2. Seed system (creates admin user + session, returns set-cookie)
    console.log(`[Setup] Seeding database with ${ADMIN_CREDENTIALS.email}...`);
    const seedResponse = await page.request.post("/api/testing", {
      headers: TEST_API_HEADERS,
      data: {
        action: "seed",
        email: ADMIN_CREDENTIALS.email,
        password: ADMIN_CREDENTIALS.password,
      },
    });

    const seedBody = await seedResponse.json();
    expect(seedResponse.status()).toBe(200);
    expect(seedBody.success).toBe(true);

    // 3. Prefer an explicit login after seed so Set-Cookie is always present.
    // Seed now also sets a session cookie, but login is the reliable contract.
    console.log(`[Setup] Logging in as ${ADMIN_CREDENTIALS.email} for storageState...`);
    const loginResponse = await page.request.post("/api/testing", {
      headers: TEST_API_HEADERS,
      data: {
        action: "login",
        email: ADMIN_CREDENTIALS.email,
        password: ADMIN_CREDENTIALS.password,
      },
    });
    expect(loginResponse.status()).toBe(200);
    const loginBody = await loginResponse.json();
    expect(loginBody.success).toBe(true);

    // 4. Extract session cookie and save storage state
    await extractAndSaveSession(page, loginResponse, ADMIN_AUTH_FILE);
  });

  setup("provision editor via test API", async ({ page }) => {
    // `/api/testing` authorizes user creation via the test secret, so the editor
    // context never inherits the admin session cookie before saving editor.json.
    console.log(`[Setup] Creating editor user ${EDITOR_CREDENTIALS.email}...`);
    const createResponse = await page.request.post("/api/testing", {
      headers: TEST_API_HEADERS,
      data: {
        action: "create-user",
        email: EDITOR_CREDENTIALS.email,
        password: EDITOR_CREDENTIALS.password,
        role: "editor",
      },
    });

    expect(createResponse.ok()).toBeTruthy();

    // Login via test API (no UI navigation)
    const loginResponse = await page.request.post("/api/testing", {
      headers: TEST_API_HEADERS,
      data: {
        action: "login",
        email: EDITOR_CREDENTIALS.email,
        password: EDITOR_CREDENTIALS.password,
      },
    });

    const loginBody = await loginResponse.json();
    expect(loginResponse.status()).toBe(200);
    expect(loginBody.success).toBe(true);

    await extractAndSaveSession(page, loginResponse, EDITOR_AUTH_FILE, EDITOR_CREDENTIALS);
  });
});
