/**
 * @file tests/unit/plugins/ab-testing-consent-registry.test.ts
 * @description A/B Testing plugin — consent gate and the zero-cost idle
 * placement registry.
 */

import { describe, expect, it } from "vitest";
import { AB_CONSENT_COOKIE, hasAbConsent, isConsentGranted } from "@src/plugins/ab-testing/consent";
import { PlacementRegistry } from "@src/plugins/ab-testing/placement-registry";
import type { AbExperiment } from "@src/plugins/ab-testing/assignment";

function experiment(id: string): AbExperiment {
  return {
    id,
    state: "active",
    goal: "signup",
    windowDays: 7,
    variants: [
      { id: "control", label: "Control", weight: 50 },
      { id: "variant", label: "Variant", weight: 50 },
    ],
  };
}

describe("ab-testing consent", () => {
  it("parses explicit grants only", () => {
    for (const grant of ["yes", "true", "1", "granted", " YES "]) {
      expect(isConsentGranted(grant)).toBe(true);
    }
    for (const denied of ["no", "false", "0", "", null, undefined, "maybe"]) {
      expect(isConsentGranted(denied)).toBe(false);
    }
  });

  it("reads the consent cookie through a structural reader", () => {
    const cookies = (value: string | undefined) => ({ get: () => value });
    expect(hasAbConsent(cookies("yes"))).toBe(true);
    expect(hasAbConsent(cookies("no"))).toBe(false);
    expect(hasAbConsent(cookies(undefined))).toBe(false);
    expect(hasAbConsent(null)).toBe(false);
    expect(AB_CONSENT_COOKIE).toBe("ab-consent");
  });
});

describe("ab-testing placement registry", () => {
  it("is empty and O(1) before any experiment is loaded", () => {
    const registry = new PlacementRegistry();
    expect(registry.isEmpty()).toBe(true);
    expect(registry.get("t1", "home-hero")).toEqual([]);
  });

  it("resolves per tenant and placement", () => {
    const registry = new PlacementRegistry();
    registry.load("t1", [
      { placement: "home-hero", experiment: experiment("exp-1") },
      { placement: "home-hero", experiment: experiment("exp-2") },
      { placement: "pricing", experiment: experiment("exp-3") },
    ]);
    expect(registry.isEmpty()).toBe(false);
    expect(registry.get("t1", "home-hero").map((e) => e.id)).toEqual(["exp-1", "exp-2"]);
    expect(registry.get("t1", "pricing").map((e) => e.id)).toEqual(["exp-3"]);
    expect(registry.get("t2", "home-hero")).toEqual([]);
  });

  it("invalidates a single experiment without disturbing the others", () => {
    const registry = new PlacementRegistry();
    registry.load("t1", [
      { placement: "home-hero", experiment: experiment("exp-1") },
      { placement: "home-hero", experiment: experiment("exp-2") },
      { placement: "pricing", experiment: experiment("exp-1") },
    ]);
    registry.invalidateExperiment("t1", "exp-1");
    expect(registry.get("t1", "home-hero").map((e) => e.id)).toEqual(["exp-2"]);
    expect(registry.get("t1", "pricing")).toEqual([]);
  });

  it("invalidates a tenant, then everything", () => {
    const registry = new PlacementRegistry();
    registry.load("t1", [{ placement: "p", experiment: experiment("exp-1") }]);
    registry.load("t2", [{ placement: "p", experiment: experiment("exp-2") }]);
    registry.invalidate("t1");
    expect(registry.get("t1", "p")).toEqual([]);
    expect(registry.get("t2", "p").map((e) => e.id)).toEqual(["exp-2"]);
    registry.invalidate();
    expect(registry.isEmpty()).toBe(true);
  });
});
