/**
 * @file tests/unit/stores/setup-store.test.ts
 * @description Tests for setup wizard store
 *
 * Tests:
 * - Initialization
 * - Step validation
 * - Production URL seeding from the request origin
 * - Password matching
 * - Error handling
 */

import { beforeEach, describe, expect, it } from "vitest";
import { setupStore } from "@src/stores/setup-store.svelte";

describe("Setup Store", () => {
  // Reset store before each test
  beforeEach(() => {
    setupStore.clear();
  });

  it("should initialize with default values", () => {
    const { wizard } = setupStore;
    expect(wizard.currentStep).toBe(0);
    expect(wizard.dbConfig.type).toBe("sqlite");
    expect(wizard.adminUser.username).toBe("");
    // Fresh wizard still carries the legacy default until an origin is applied.
    expect(wizard.systemSettings.hostProd).toBe("https://localhost:5173");
  });

  describe("seedHostProdFromOrigin", () => {
    it.each<[string, string | null, string]>([
      // [current hostProd, request origin, expected hostProd]
      ["https://localhost:5173", "https://cms.example.com", "https://cms.example.com"],
      ["https://localhost:5173", "http://localhost:4173/setup?step=1", "http://localhost:4173"],
      // A user-entered URL is never clobbered.
      ["https://mysite.example.org", "https://cms.example.com", "https://mysite.example.org"],
      // Invalid origins leave the current value untouched.
      ["https://localhost:5173", "not a url", "https://localhost:5173"],
      ["https://localhost:5173", null, "https://localhost:5173"],
    ])("current=%j + origin=%j → %j", (current, origin, expected) => {
      const { wizard } = setupStore;
      wizard.systemSettings.hostProd = current;

      setupStore.seedHostProdFromOrigin(origin);

      expect(wizard.systemSettings.hostProd).toBe(expected);
    });
  });

  it("should validate step 0 (Database) correctly", () => {
    const { wizard } = setupStore;

    // Initial state should PASS validation because defaults are valid (localhost, etc causes valid schema)
    expect(setupStore.validateStep(0, false)).toBe(true);

    // Test invalid state
    wizard.dbConfig.host = "";
    expect(setupStore.validateStep(0, false)).toBe(false);

    // Restore valid data
    wizard.dbConfig.host = "localhost";
    wizard.dbConfig.port = "27017";
    wizard.dbConfig.name = "testdb";
    // User/pass are optional for some DBs but let's assume valid

    // Actually the schema might require them or not, checking defaults
    // Schema usually requires non-empty strings if not optional

    // Let's set everything to be safe
    wizard.dbConfig.user = "root";
    wizard.dbConfig.password = "pass";

    expect(setupStore.validateStep(0, false)).toBe(true);
  });

  it("should update step index", () => {
    const { wizard } = setupStore;
    wizard.currentStep = 1;
    expect(wizard.currentStep).toBe(1);
  });

  it("should handle admin user validation", () => {
    const { wizard } = setupStore;

    wizard.adminUser.username = "admin";
    wizard.adminUser.email = "invalid-email";
    wizard.adminUser.password = "123";
    wizard.adminUser.confirmPassword = "123";

    // Should fail email validation
    expect(setupStore.validateStep(1, false)).toBe(false);

    wizard.adminUser.email = "admin@example.com";
    // Password too short (usually 8 chars)
    expect(setupStore.validateStep(1, false)).toBe(false);

    wizard.adminUser.password = "Password123!";
    wizard.adminUser.confirmPassword = "Password123!";

    expect(setupStore.validateStep(1, false)).toBe(true);
  });

  it("derives password-match from the admin credentials without mutating store internals", () => {
    const { wizard } = setupStore;
    wizard.adminUser.password = "Password123!";
    wizard.adminUser.confirmPassword = "Mismatch123!";

    expect(setupStore.passwordRequirements.match).toBe(false);

    wizard.adminUser.confirmPassword = "Password123!";
    expect(setupStore.passwordRequirements.match).toBe(true);
  });
});
