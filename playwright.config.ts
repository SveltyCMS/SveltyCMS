/**
 * @file playwright.config.ts
 * @description Playwright test configuration for SveltyCMS
 *
 * Project architecture:
 * - wizard:     Setup wizard on clean slate (serial, port 5174 fallback)
 * - firstuser:  Signup + OAuth before auth seeding (serial)
 * - auth-setup: Seed users + login test + save auth state (serial)
 * - chromium:   All CMS routes — fully parallel, sharded in CI
 * - mobile:     Phone viewport (touch + mobile UA) for the admin shell/mobile specs
 * - chromium-csp: CSP-enforced Chromium project (`bypassCSP: false`) — always configured,
 *                 runs only `csp-enforcement.spec.ts` against the preview build. The
 *                 e2e matrix runs it as its own row: `bun run test:e2e --
 *                 --project=chromium-csp tests/e2e/csp-enforcement.spec.ts`.
 * - webkit:        Opt-in (`PW_WEBKIT=1`, after `bun x playwright install webkit`) —
 *                  runs the smoke contract on Safari's engine, where :has(), container
 *                  queries and touch-pointer synthesis diverge from Chromium
 * - firefox-smoke: Always configured for the core smoke contract on Gecko (install with
 *                  `bun x playwright install firefox`). CI runs it as the `firefox-smoke`
 *                  matrix row. With `CROSS_BROWSER=true` it also runs the login/dashboard
 *                  accessibility contracts.
 * - webkit-smoke:  Opt-in (`CROSS_BROWSER=true`, after `bun x playwright install webkit`) —
 *                  runs core smoke + login/dashboard accessibility contracts on WebKit
 *
 * Projects run in dependency order. In CI, e2e-prep runs wizard →
 * firstuser → auth-setup sequentially, then the e2e matrix runs the chromium
 * shards plus the dedicated `mobile`, `chromium-csp` and `firefox-smoke` rows.
 *
 * Local default (CI-parity): `bun run test:e2e` → scripts/runs/run-e2e.ts
 *   (preview server :4173, COMPILE_ALL_ADAPTERS build, wizard → auth-setup → chromium)
 * Dev-server shortcut: `bun run test:e2e:dev` (Vite :5173) — not CI-identical.
 */

import { defineConfig, devices } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { E2E_AUTH_DIR, E2E_MEDIA_FOLDER } from "./tests/e2e/harness-paths";

// Every process this config starts (webServer, globalSetup, workers) writes test
// uploads to the harness-owned root. Never leave this unset: globalSetup empties
// the media root, and the dev server serves the developer's `mediaFolder` from
// this same checkout.
process.env.MEDIA_FOLDER = E2E_MEDIA_FOLDER;

// Ensure .auth directory exists for secret sync
const authDir = E2E_AUTH_DIR;
if (!existsSync(authDir)) {
  mkdirSync(authDir, { recursive: true });
}

// Share one test secret across all Playwright workers for explicit /api/testing calls.
const SECRET_FILE = join(authDir, "test-secret.txt");
let TEST_API_SECRET = process.env.TEST_API_SECRET;

if (!TEST_API_SECRET) {
  if (existsSync(SECRET_FILE)) {
    TEST_API_SECRET = readFileSync(SECRET_FILE, "utf-8").trim();
  } else {
    TEST_API_SECRET = randomUUID();
    writeFileSync(SECRET_FILE, TEST_API_SECRET);
  }
}

// Ensure workers inherit the secret so they can authenticate testing endpoints
process.env.TEST_API_SECRET = TEST_API_SECRET;

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "**/*.{test,spec}.ts",
  outputDir: process.env.PLAYWRIGHT_OUTPUT_DIR || "./tests/test-results",
  timeout: 90_000,
  expect: {
    timeout: 10 * 1000,
    toHaveScreenshot: {
      animations: "disabled",
      maxDiffPixelRatio: 0.02,
      threshold: 0.25,
    },
  },
  snapshotPathTemplate: "{testDir}/{testFileDir}/{testFileName}-snapshots/{arg}-{projectName}{ext}",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // CI runs one retry so a retried-pass is visible as `flaky`; locally retries
  // are opt-in (`PLAYWRIGHT_RETRIES=1`) so the flake budget can measure them.
  retries: process.env.CI ? 1 : Number.parseInt(process.env.PLAYWRIGHT_RETRIES || "0", 10),
  workers: process.env.PLAYWRIGHT_WORKERS ? Number.parseInt(process.env.PLAYWRIGHT_WORKERS, 10) : 4,
  // CI: compact dots (failures still expand) + GitHub annotations + HTML/JSON for artifacts.
  // Local: readable list + the same JSON so `bun run flake:budget` reads the run
  // that just finished instead of a stale file.
  reporter: process.env.CI
    ? [
        ["dot"],
        ["github"], // inline annotations on the PR check
        [
          "html",
          {
            outputFolder: process.env.PLAYWRIGHT_HTML_REPORT || "tests/playwright-report",
            open: "never",
          },
        ],
        // Machine-readable for scripts/ci/ci-report-playwright.ts → GITHUB_STEP_SUMMARY
        [
          "json",
          { outputFile: process.env.PLAYWRIGHT_JSON_OUTPUT || "tests/playwright-results.json" },
        ],
      ]
    : [
        ["list"],
        [
          "html",
          {
            outputFolder: process.env.PLAYWRIGHT_HTML_REPORT || "tests/playwright-report",
            open: "never",
          },
        ],
        [
          "json",
          { outputFile: process.env.PLAYWRIGHT_JSON_OUTPUT || "tests/playwright-results.json" },
        ],
      ],

  use: {
    // Default: Vite dev server (port 5173). CI sets PLAYWRIGHT_TEST_BASE_URL.
    baseURL: process.env.PLAYWRIGHT_TEST_BASE_URL || "http://127.0.0.1:5173",
    extraHTTPHeaders: {
      "x-test-mode": "true",
      "x-test-worker-index": process.env.TEST_WORKER_INDEX || "0",
      "x-test-secret": TEST_API_SECRET || "",
      Origin: process.env.PLAYWRIGHT_TEST_BASE_URL || "http://127.0.0.1:4173",
    },
    launchOptions: {
      slowMo: Number.parseInt(process.env.SLOW_MO || "0", 10),
      // Chromium refuses to start with its setuid sandbox when the process runs as
      // root, which is the normal case inside our CI-parity container. GitHub runners
      // run as a non-root user, so this stays a no-op there.
      args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
    },
    trace: "on-first-retry",
    video: "retain-on-failure",
    bypassCSP: true,
  },

  // Auto-start Vite dev server when running in isolation (no PLAYWRIGHT_TEST_BASE_URL set)
  webServer: process.env.PLAYWRIGHT_TEST_BASE_URL
    ? undefined
    : {
        command: "bun run dev",
        port: 5173,
        timeout: 120_000,
        env: {
          PLAYWRIGHT_TEST: "1",
          TEST_MODE: "true",
          // The in-page "enter a new password" form only exists while the server is allowed to
          // return the reset link, which the B1 fix defaults to OFF. E2E drives that real form, so
          // the harness opts in the same way a developer does locally — test-only, never production.
          ALLOW_PASSWORD_RESET_LINK_IN_RESPONSE: "true",
          DB_TYPE: process.env.DB_TYPE || "sqlite",
          DB_HOST: process.env.DB_HOST || "127.0.0.1",
          DB_NAME: process.env.DB_NAME || "e2e_auth_test",
          MEDIA_FOLDER: E2E_MEDIA_FOLDER,
          JWT_SECRET_KEY: process.env.JWT_SECRET_KEY || "Integration-Test-JWT-Secret-Key-2026",
          ENCRYPTION_KEY:
            process.env.ENCRYPTION_KEY ||
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        },
        reuseExistingServer: true,
      },

  globalSetup: "./tests/e2e/global.setup.ts",

  projects: [
    {
      name: "wizard",
      use: { baseURL: process.env.PLAYWRIGHT_TEST_BASE_URL || "http://127.0.0.1:5173" },
      testMatch: "routes/setup/setup-wizard.spec.ts",
      workers: 1,
      // Timing-sensitive interactions (portal confirm dialogs, stepper, real
      // SMTP/DNS attempts to dead hosts). Every project depends on the wizard
      // completing — one flake would skip the whole chain, so absorb it here.
      retries: 2,
    },
    {
      name: "firstuser",
      // Wizard must finish first: both projects share one SQLite DB, and the
      // wizard resets system state mid-spec. Running them concurrently made
      // signup/setup see each other's intermediate state (root → /setup race,
      // view flips mid-toggle). Playwright runs dependencies to completion
      // before the dependent project starts.
      dependencies: ["wizard"],
      testMatch: ["**/login/signup.spec.ts"],
      workers: 1,
    },
    // OAuth tests require a real IdP — run manually when configured
    // bun x playwright test tests/e2e/routes/login/oauth.spec.ts --project=firstuser
    {
      name: "oauth",
      testMatch: ["**/login/oauth.spec.ts"],
      workers: 1,
      // Only included in CI when OAUTH_ENABLED=true
      ...(process.env.CI === "true" && process.env.OAUTH_ENABLED !== "true"
        ? { testIgnore: ["**/*.spec.ts"] }
        : {}),
    },
    {
      name: "auth-setup",
      testMatch: [/auth\.setup\.ts/, /routes\/login\/login\.spec\.ts/],
      dependencies: ["firstuser"],
      workers: 1,
    },
    {
      name: "chromium",
      testIgnore: [
        "**/setup/setup-wizard.spec.ts",
        // Phone/tablet-viewport specs run in the `mobile` & `tablet` projects below — a narrow
        // window in this project would only test the desktop branch squeezed.
        "**/routes/mobile/**",
        "**/auth.setup.ts",
        "**/routes/login/login.spec.ts",
        "**/routes/login/signup.spec.ts",
        "**/routes/login/oauth.spec.ts",
      ],
      use: {
        ...devices["Desktop Chrome"],
        headless: !!process.env.CI,
        ...(existsSync(join(authDir, "admin.json"))
          ? { storageState: join(authDir, "admin.json") }
          : {}),
      },
      dependencies: process.env.SKIP_E2E_DEPS === "true" ? [] : ["auth-setup"],
    },
    {
      // Phone viewport with touch + mobile user agent. The admin shell keys its
      // navigation branch on `screen.isMobile` (md breakpoint) and the media
      // gallery renders cards instead of a table below md, so these specs need a
      // real mobile context (`isMobile`, `hasTouch`, phone UA) — a narrow window
      // in the chromium project renders the desktop branch and proves nothing.
      // Scope is the spec directory, so the suite stays one job in CI.
      name: "mobile",
      testMatch: ["**/routes/mobile/**/*.spec.ts"],
      use: {
        ...devices["Pixel 7"],
        headless: !!process.env.CI,
        ...(existsSync(join(authDir, "admin.json"))
          ? { storageState: join(authDir, "admin.json") }
          : {}),
      },
      dependencies: process.env.SKIP_E2E_DEPS === "true" ? [] : ["auth-setup"],
    },
    {
      // Tablet viewport (810x1080, touch enabled) — exercises the md..lg
      // compact-sidebar (120px) + hidden right-sidebar + split-pane breakpoint.
      name: "tablet",
      testMatch: ["**/routes/mobile/multi-device-authoring-and-ergonomics.spec.ts"],
      use: {
        ...devices["iPad (gen 7)"],
        browserName: "chromium",
        headless: !!process.env.CI,
        ...(existsSync(join(authDir, "admin.json"))
          ? { storageState: join(authDir, "admin.json") }
          : {}),
      },
      dependencies: process.env.SKIP_E2E_DEPS === "true" ? [] : ["auth-setup"],
    },
    {
      // CSP enforcement contract. The global `bypassCSP: true` lets the browser
      // ignore the page's Content-Security-Policy; this project flips it off (and
      // the spec repeats `test.use({ bypassCSP: false })` for unfiltered runs) so
      // it can prove the real nonce policy is enforced: header present, pages
      // load with zero violations, injected inline scripts are refused.
      //
      // Runs against the preview build in CI and via run-e2e (`:4173`); the Vite
      // dev server's HMR socket is handled in the spec as a dev-only allowance.
      name: "chromium-csp",
      testMatch: ["**/csp-enforcement.spec.ts"],
      workers: 1,
      use: {
        ...devices["Desktop Chrome"],
        headless: !!process.env.CI,
        bypassCSP: false,
        ...(existsSync(join(authDir, "admin.json"))
          ? { storageState: join(authDir, "admin.json") }
          : {}),
      },
      dependencies: process.env.SKIP_E2E_DEPS === "true" ? [] : ["auth-setup"],
    },
    // Opt-in Safari/WebKit engine contract. Chromium stays the CI default; this
    // project exists so a component that depends on Chromium-only behaviour
    // (`:has()`, container queries, touch-pointer synthesis) has a reproducible
    // cross-engine check. Enable with: bun x playwright install webkit, then
    //   PW_WEBKIT=1 bun run test:e2e -- --project=webkit tests/e2e/smoke.spec.ts
    ...(process.env.PW_WEBKIT === "1"
      ? [
          {
            name: "webkit",
            testMatch: ["**/smoke.spec.ts"],
            use: {
              ...devices["Desktop Safari"],
              headless: true,
              ...(existsSync(join(authDir, "admin.json"))
                ? { storageState: join(authDir, "admin.json") }
                : {}),
            },
            dependencies: process.env.SKIP_E2E_DEPS === "true" ? [] : ["auth-setup"],
          },
        ]
      : []),
    // Always-on Gecko smoke project. CI runs it as the `firefox-smoke` matrix
    // row (see .github/workflows/e2e-matrix.ts); the runner installs Firefox
    // first with `bun x playwright install firefox`. `bun run test:e2e` still
    // defaults to `--project=chromium`, so this does not make Firefox a local
    // prerequisite unless the project is selected.
    //
    // `CROSS_BROWSER=true` widens the same project to the login/dashboard
    // accessibility contracts and adds the opt-in WebKit smoke project.
    {
      name: "firefox-smoke",
      testMatch: [
        "smoke.spec.ts",
        ...(process.env.CROSS_BROWSER === "true"
          ? ["routes/login/accessibility.spec.ts", "routes/dashboard/accessibility.spec.ts"]
          : []),
      ],
      use: {
        ...devices["Desktop Firefox"],
        headless: !!process.env.CI,
        ...(existsSync(join(authDir, "admin.json"))
          ? { storageState: join(authDir, "admin.json") }
          : {}),
      },
      dependencies: process.env.SKIP_E2E_DEPS === "true" ? [] : ["auth-setup"],
    },
    ...(process.env.CROSS_BROWSER === "true"
      ? [
          {
            name: "webkit-smoke",
            testMatch: [
              "smoke.spec.ts",
              "routes/login/accessibility.spec.ts",
              "routes/dashboard/accessibility.spec.ts",
            ],
            use: {
              ...devices["Desktop Safari"],
              headless: !!process.env.CI,
              ...(existsSync(join(authDir, "admin.json"))
                ? { storageState: join(authDir, "admin.json") }
                : {}),
            },
            dependencies: process.env.SKIP_E2E_DEPS === "true" ? [] : ["auth-setup"],
          },
        ]
      : []),
  ],
});
