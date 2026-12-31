/**
 * @file tests/unit/setup/setup-ui-contract.test.ts
 * @description Contract tests preventing drift on the setup wizard UI.
 *
 * Features:
 * - Asserts all locale files match the default 12-character password minimum
 * - Asserts setup store and auth service agree on the default minimum (12)
 * - Asserts the Redis connected button matches the DB test button (`primary`)
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

function readUtf8(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf-8");
}

/** Assert a catalog key exists and mentions/omits the expected copy markers. */
function assertLocaleMentions(
  catalog: Record<string, string>,
  file: string,
  key: string,
  must: RegExp,
  mustNot: RegExp,
): void {
  const value = catalog[key];
  expect(value, `${file}:${key} should exist`).toBeTruthy();
  expect(value, `${file}:${key} should match ${must}`).toMatch(must);
  expect(value, `${file}:${key} must not match ${mustNot}`).not.toMatch(mustNot);
}

describe("Setup wizard UI contracts", () => {
  it("aligns password minimum length (12) across server, setup store, fallback, and all locales", () => {
    const authService = readUtf8("src/databases/auth/auth-service.ts");
    const setupStore = readUtf8("src/stores/setup-store.svelte.ts");
    const adminConfig = readUtf8("src/routes/setup/admin-config.svelte");

    expect(authService).toMatch(
      /Math\.min\(128,\s*Math\.max\(8,\s*Math\.trunc\(parsed\)\)\)\s*:\s*12/,
    );
    expect(setupStore).toMatch(/wizard\.adminUser\.password\.length\s*>=\s*12/);
    expect(adminConfig).toContain("Minimum 12 characters");
    expect(adminConfig).not.toContain("Minimum 8 characters");

    const messagesDir = path.join(ROOT, "src", "messages");
    const localeFiles = fs.readdirSync(messagesDir).filter((f) => f.endsWith(".json"));
    expect(localeFiles.length).toBeGreaterThanOrEqual(8);

    for (const file of localeFiles) {
      const json = JSON.parse(readUtf8(`src/messages/${file}`)) as Record<string, string>;
      for (const key of [
        "setup_help_admin_password",
        "setup_help_admin_password_requirements_length",
      ]) {
        assertLocaleMentions(json, file, key, /\b12\b/, /\b8\b/);
      }
    }
  });

  it("uses primary variant for the connected Redis test button to match the DB test button", () => {
    const dbConfig = readUtf8("src/routes/setup/database-config.svelte");
    expect(dbConfig).toContain(
      "variant={setupStore.wizard.redisTestPassed ? 'primary' : 'tertiary'}",
    );
    expect(dbConfig).not.toContain(
      "variant={setupStore.wizard.redisTestPassed ? 'success' : 'tertiary'}",
    );
  });

  it("keeps #step-content scrollable with explicit scrollbar styling and bottom clearance", () => {
    const setupPage = readUtf8("src/routes/setup/+page.svelte");
    expect(setupPage).toContain('id="step-content"');
    expect(setupPage).toMatch(/min-h-0 flex-1 overflow-x-hidden overflow-y-auto.*pb-10/);
    expect(setupPage).toContain("scrollbar-color");
  });

  it("surfaces blocking reasons and setup errors instead of failing silently", () => {
    const setupPage = readUtf8("src/routes/setup/+page.svelte");
    const setupStore = readUtf8("src/stores/setup-store.svelte.ts");

    expect(setupPage).toContain('data-testid="setup-error-banner"');
    expect(setupPage).toMatch(/\{blockedReason\}/);
    expect(setupPage).toContain("setupBlockingReason(");
    expect(setupStore).toMatch(/wizard\.errorMessage\s*=\s*data\.error/);
  });
});
