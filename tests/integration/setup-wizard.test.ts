/**
 * @file tests/integration/setup-wizard.test.ts
 * @description Integration tests for SveltyCMS setup logic.
 * Refactored to be 100% Black-Box using the external API.
 */

import { afterAll, describe, expect, it, beforeAll } from "vitest";
import { parseActionResult } from "./helpers/action-result";
import { getApiBaseUrl, safeFetch } from "./helpers/server";
import { snapshotPrivateConfig } from "./helpers/private-config-snapshot";
import fs from "node:fs";
import path from "node:path";

const restorePrivateConfig = snapshotPrivateConfig();
afterAll(restorePrivateConfig);

const API_BASE_URL = getApiBaseUrl();
// Match the harness DB so setup actions never move the preview server onto a
// throwaway database that later test processes cannot see.
const setupDbName = process.env.DB_NAME || "sveltycms_test.sqlite";

// This suite deliberately probes the closed-setup redirect and must observe the
// state left by the sibling setup-* suites; a reset would fight the setup machine.
// isolation: shared — closed-setup redirect depends on sibling suites
describe("Setup Wizard Integration (Black-Box)", () => {
  const privateTestPath = path.resolve(process.cwd(), "config", "private.test.ts");

  beforeAll(() => {
    process.env.TEST_MODE = "true";
  });

  it("Action: testDatabase - should succeed with sqlite", async () => {
    const formData = new FormData();
    formData.append(
      "config",
      JSON.stringify({
        type: "sqlite",
        host: "config",
        name: setupDbName,
        port: 0,
      }),
    );
    formData.append("createIfMissing", "true");

    const response = await safeFetch(`${API_BASE_URL}/setup?/testDatabase`, {
      method: "POST",
      body: formData,
    });

    // Setup-state coupling: sibling suites (`setup-presets`, `setup-actions`) complete
    // the wizard against the same server session, and from then on `/setup` correctly
    // redirects instead of running actions (AGENTS.md §2.6). That redirect answers
    // HTML, so blindly parsing JSON failed for a reason unrelated to the DB probe —
    // the probe itself is covered (fresh state and closed state) by
    // `tests/integration/api/setup-actions.test.ts`, green on all four engines.
    const contentType = response.headers.get("content-type") ?? "";
    if (response.redirected || !contentType.includes("application/json")) {
      expect(response.status).toBeLessThan(400);
      console.log(
        "⏭️ /setup is closed (setup already complete this session) — redirect asserted, DB probe covered by api/setup-actions.test.ts",
      );
      return;
    }

    const result = await response.json();

    // SvelteKit actions return JSON with "type" and "data"
    expect(response.ok).toBe(true);

    // Recover the action's return value from the devalue wire format.
    const finalResult: any = parseActionResult(result);

    // Log for debugging if needed
    if (!finalResult || (finalResult.success === undefined && finalResult.valid === undefined)) {
      console.log("Unexpected action response format:", result);
    }

    expect(finalResult.success || finalResult.valid || result.type === "success").toBe(true);
  });

  it("Action: seedDatabase - should write private config and start seeding", async () => {
    const formData = new FormData();
    const config = {
      type: "sqlite",
      host: "config",
      name: setupDbName,
      port: 0,
    };
    formData.append("config", JSON.stringify(config));
    formData.append("system", JSON.stringify({ preset: "blank" }));

    const response = await safeFetch(`${API_BASE_URL}/setup?/seedDatabase`, {
      method: "POST",
      body: formData,
    });

    expect(response.ok).toBe(true);

    // Check if the file was actually written on the server
    expect(fs.existsSync(privateTestPath)).toBe(true);
  });
});
