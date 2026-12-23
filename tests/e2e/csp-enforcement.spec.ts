/**
 * @file tests/e2e/csp-enforcement.spec.ts
 * @description Proves the page Content-Security-Policy is enforced by the browser.
 *
 * Runs in the `chromium-csp` project (`bypassCSP: false`); the file-level
 * `test.use` repeats the override so unfiltered chromium runs (and the nightly
 * flake-probe) also enforce CSP. Every other project inherits the global
 * `bypassCSP: true`, so this is the only E2E suite where the browser actually
 * applies the policy SvelteKit emits.
 *
 * Coverage:
 * - `/login` returns the strict nonce CSP header, hydrates, renders the auth
 *   surface, and emits zero `securitypolicyviolation` events
 * - An authenticated admin page (`/user`, via the shared admin storageState)
 *   does the same under the same enforced policy
 * - A DOM-injected inline `<script>` is refused (probe never executes) and
 *   fires a `script-src` violation — the assertion fails if CSP is disabled,
 *   bypassed, or regressed to `'unsafe-inline'`
 *
 * Features:
 * - Violation collector is installed with `addInitScript` at document creation,
 *   so it sees violations from the first parsed script onward
 * - Also checks console errors through the shared zero-error fixture
 * - Vite dev-mode HMR websocket is the only allowance (preview CI has no HMR)
 */

import { expect, test, type Page } from "./fixtures";
import { loginAsAdmin, waitForHydration } from "./helpers/auth";
import { seedCookieConsent } from "./helpers/cookie-consent";

const ACTION_TIMEOUT = 20_000;

// Defense in depth: the `chromium-csp` project already sets `bypassCSP: false`,
// but this file-level override keeps CSP enforced if the spec is selected by
// another unfiltered runner (e.g. the nightly flake-probe runs newest specs
// under `--project=chromium`, which inherits the global `bypassCSP: true`).
test.use({ bypassCSP: false });

type CspViolation = {
  effectiveDirective: string;
  violatedDirective: string;
  blockedURI: string;
  sample: string;
  sourceFile: string;
};

type CspProbeWindow = Window & {
  __cspViolations?: CspViolation[];
  __cspInlineProbe?: string;
};

/**
 * Install the violation collector before any page script runs. Playwright
 * injects init scripts via CDP in the main world, so the collector itself is
 * not subject to the page CSP and observes violations emitted while the first
 * document scripts are parsed.
 */
async function installCspProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as CspProbeWindow;
    const violations: CspViolation[] = [];
    w.__cspViolations = violations;
    document.addEventListener("securitypolicyviolation", (event: Event) => {
      const violation = event as SecurityPolicyViolationEvent;
      violations.push({
        effectiveDirective: violation.effectiveDirective,
        violatedDirective: violation.violatedDirective,
        blockedURI: violation.blockedURI,
        sample: violation.sample ?? "",
        sourceFile: violation.sourceFile ?? "",
      });
    });
  });
}

async function readCspViolations(page: Page): Promise<CspViolation[]> {
  return page.evaluate(() => {
    const w = window as unknown as CspProbeWindow;
    return w.__cspViolations ?? [];
  });
}

function describeViolations(violations: readonly CspViolation[]): string {
  return violations
    .map((violation) => {
      const directive = violation.effectiveDirective || violation.violatedDirective;
      const blocked = violation.blockedURI || "(inline)";
      return `${directive} blocked ${blocked}${violation.sample ? ` — ${violation.sample}` : ""}`;
    })
    .join("\n");
}

/**
 * Assert the document carries SvelteKit's nonce-mode page policy from
 * `vite.config.ts` — a per-request nonce, `'strict-dynamic'`, and no
 * `'unsafe-inline'` / `'unsafe-eval'` in `script-src`.
 */
function assertStrictPageCsp(header: string | undefined, url: string): void {
  expect(header, `${url} response is missing Content-Security-Policy`).toBeTruthy();
  const policy = header ?? "";
  const scriptSrc = policy
    .split(";")
    .map((directive) => directive.trim())
    .find((directive) => /^script-src(?:\s|$)/i.test(directive));
  expect(scriptSrc, `${url} CSP has no script-src directive: ${policy}`).toBeDefined();

  const directive = scriptSrc ?? "";
  expect(directive, `${url} script-src must carry a per-request nonce: ${directive}`).toMatch(
    /'nonce-[^']+'/,
  );
  expect(directive, `${url} script-src must use strict-dynamic: ${directive}`).toContain(
    "'strict-dynamic'",
  );
  expect(directive, `${url} script-src must not allow unsafe-inline: ${directive}`).not.toContain(
    "'unsafe-inline'",
  );
  expect(directive, `${url} script-src must not allow unsafe-eval: ${directive}`).not.toContain(
    "'unsafe-eval'",
  );
}

/**
 * Vite's dev client (not present in the preview build CI runs) opens a
 * same-host `ws://` HMR socket. `vite.config.ts` allows `connect-src 'self'
 * https: wss:` but not `ws:`, so the dev server reports that single socket as a
 * violation. Ignore it only when the Vite client is actually loaded; every
 * other directive is still enforced in dev, and the preview build compares the
 * full list against `[]`.
 */
async function expectNoCspViolations(page: Page, label: string): Promise<void> {
  const violations = await readCspViolations(page);
  const usesViteDevClient = await page.evaluate(() =>
    performance.getEntriesByType("resource").some((entry) => entry.name.includes("/@vite/client")),
  );
  const relevant = usesViteDevClient
    ? violations.filter(
        (violation) =>
          !(
            violation.effectiveDirective === "connect-src" &&
            /^wss?:\/\//i.test(violation.blockedURI)
          ),
      )
    : violations;

  expect(relevant, `${label} emitted CSP violation(s):\n${describeViolations(relevant)}`).toEqual(
    [],
  );
}

test.describe("CSP enforcement (chromium-csp project)", () => {
  test.describe("normal page loads", () => {
    test.describe("unauthenticated login page", () => {
      test.use({ storageState: { cookies: [], origins: [] } });

      test.beforeEach(async ({ page }) => {
        await installCspProbe(page);
        await seedCookieConsent(page);
      });

      test("loads hydrated under the nonce policy with no violations", async ({ page }) => {
        const response = await page.goto("/login", { waitUntil: "load" });
        expect(response, "/login navigation must return a document response").not.toBeNull();
        assertStrictPageCsp(response?.headers()["content-security-policy"], "/login");

        await waitForHydration(page);
        // Hydration already proves the nonce'd client scripts ran; the chooser
        // or form proves the auth surface actually rendered.
        await expect(
          page
            .getByTestId("signin-icon")
            .or(page.getByTestId("signin-email"))
            .or(page.getByTestId("signup-icon"))
            .first(),
        ).toBeVisible({ timeout: ACTION_TIMEOUT });

        await expectNoCspViolations(page, "/login");
      });
    });

    test.describe("authenticated admin page", () => {
      test.beforeEach(async ({ page }) => {
        await installCspProbe(page);
        await seedCookieConsent(page);
      });

      test("loads hydrated under the nonce policy with no violations", async ({ page }) => {
        // `loginAsAdmin` reuses the shared admin storageState when valid and
        // re-authenticates through the testing API if it went stale; record the
        // final document response so the CSP header is checked on the page the
        // browser actually loaded.
        const documents: Array<{ url: string; csp: string | undefined }> = [];
        page.on("response", (response) => {
          if (response.request().resourceType() !== "document") return;
          documents.push({
            url: response.url(),
            csp: response.headers()["content-security-policy"],
          });
        });

        await loginAsAdmin(page, "/user");
        expect(page.url(), "admin session must land on /user").toMatch(/\/user/);
        expect(page.url()).not.toMatch(/\/login/);

        const finalDocument = documents.at(-1);
        expect(finalDocument, "/user must return a document response").toBeDefined();
        assertStrictPageCsp(finalDocument?.csp, finalDocument?.url ?? "/user");

        await waitForHydration(page);
        await expect(page.getByTestId("user-account-page")).toBeVisible({
          timeout: ACTION_TIMEOUT,
        });

        await expectNoCspViolations(page, "/user");
      });
    });
  });

  test.describe("injected inline script", () => {
    test.use({
      storageState: { cookies: [], origins: [] },
      // The probe deliberately inserts an inline <script>; Chromium reports the
      // CSP refusal as a console error. That refusal is the assertion below, so
      // the zero-error fixture expects exactly this message. Chromium 161 reworded
      // the refusal ("Executing inline script violates…") from the older
      // "Refused to execute inline script…"; accept both.
      expectedConsoleErrors: [/Refused to execute inline script|Executing inline script violates/i],
    });

    test.beforeEach(async ({ page }) => {
      await installCspProbe(page);
      await seedCookieConsent(page);
    });

    test("is blocked by CSP and reports a script-src violation", async ({ page }) => {
      // Inject a *parser-inserted* inline script into the real `/login` document
      // (the actual XSS vector: an inline `<script>` in HTML). This is the path a
      // nonce + `strict-dynamic` policy must refuse, and the browser reports it as
      // `blockedURI: "inline"` / `effectiveDirective: script-src-elem`.
      //
      // A `document.createElement("script")` DOM injection is deliberately NOT used
      // here: Chromium 161 (bundled with Playwright 1.66.1) has a `strict-dynamic`
      // regression that lets non-parser-inserted inline scripts run, so that variant
      // would not exercise the policy the page actually emits.
      await page.route(
        (url) => url.pathname === "/login",
        async (route) => {
          const response = await route.fetch();
          const html = await response.text();
          const injected = html.replace(
            "</head>",
            '<script>window.__cspInlineProbe = "executed";</script></head>',
          );
          // `response.text()` returns decompressed bytes; strip encoding/length
          // headers so Playwright does not trigger `net::ERR_CONTENT_DECODING_FAILED`
          // when replaying the rewritten HTML.
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(response.headers())) {
            const lower = key.toLowerCase();
            if (
              lower === "content-encoding" ||
              lower === "content-length" ||
              lower === "transfer-encoding"
            ) {
              continue;
            }
            headers[key] = value;
          }
          await route.fulfill({ status: response.status(), headers, body: injected });
        },
      );

      await page.goto("/login", { waitUntil: "load" });
      await waitForHydration(page);

      await expect
        .poll(
          async () => {
            const violations = await readCspViolations(page);
            return violations.some(
              (violation) =>
                violation.blockedURI === "inline" &&
                /script-src/i.test(violation.effectiveDirective),
            );
          },
          {
            timeout: 5_000,
            message: "CSP must block the injected inline script and fire a securitypolicyviolation",
          },
        )
        .toBe(true);

      const probe = await page.evaluate(() => {
        const w = window as unknown as CspProbeWindow;
        return w.__cspInlineProbe ?? null;
      });
      expect(probe, "the inline script must not execute when CSP is enforced").toBeNull();
    });
  });
});
