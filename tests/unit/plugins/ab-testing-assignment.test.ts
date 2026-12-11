/**
 * @file tests/unit/plugins/ab-testing-assignment.test.ts
 * @description A/B Testing plugin — deterministic sticky assignment, audience
 * eligibility and HMAC-signed assignment tickets.
 */

import { describe, expect, it } from "vitest";
import {
  assignVariant,
  bucketOf,
  isEligible,
  pseudonym,
  signTicket,
  verifyTicket,
  type AbExperiment,
} from "@src/plugins/ab-testing/assignment";

const SECRET = "a-very-long-test-signing-secret-please";

function experiment(overrides: Partial<AbExperiment> = {}): AbExperiment {
  return {
    id: "exp-1",
    state: "active",
    goal: "signup",
    windowDays: 7,
    variants: [
      { id: "control", label: "Control", weight: 50 },
      { id: "variant", label: "Variant", weight: 50 },
    ],
    ...overrides,
  };
}

describe("ab-testing assignment", () => {
  it("buckets deterministically per experiment + visitor", () => {
    expect(bucketOf("exp-1", "visitor-a")).toBe(bucketOf("exp-1", "visitor-a"));
    expect(bucketOf("exp-1", "visitor-a")).not.toBe(bucketOf("exp-1", "visitor-b"));
    expect(bucketOf("exp-1", "visitor-a")).toBeGreaterThanOrEqual(0);
    expect(bucketOf("exp-1", "visitor-a")).toBeLessThan(1);
  });

  it("keeps a visitor in the same variant across calls and placements", () => {
    const config = experiment();
    const first = assignVariant(config, "visitor-a");
    expect(first).toBeDefined();
    for (let i = 0; i < 10; i++) {
      expect(assignVariant(config, "visitor-a")?.id).toBe(first!.id);
    }
  });

  it("splits roughly evenly across many visitors", () => {
    const config = experiment();
    let control = 0;
    for (let i = 0; i < 2000; i++) {
      if (assignVariant(config, `visitor-${i}`)?.id === "control") control++;
    }
    expect(control).toBeGreaterThan(850);
    expect(control).toBeLessThan(1150);
  });

  it("honours experiment state", () => {
    expect(assignVariant(experiment({ state: "draft" }), "v")).toBeUndefined();
    expect(assignVariant(experiment({ state: "paused" }), "v")?.id).toBe("control");
    expect(assignVariant(experiment({ state: "finished", winner: "variant" }), "v")?.id).toBe(
      "variant",
    );
  });

  it("respects audience participation and device filters", () => {
    expect(
      isEligible(experiment({ audience: { device: "mobile" } }), "v", { device: "desktop" }),
    ).toBe(false);
    expect(
      isEligible(experiment({ audience: { device: "mobile" } }), "v", { device: "mobile" }),
    ).toBe(true);
    const noParticipation = experiment({ audience: { participation: 0 } });
    expect(isEligible(noParticipation, "v")).toBe(false);
  });

  it("pins a variant in preview mode", () => {
    expect(assignVariant(experiment(), "v", {}, "variant")?.id).toBe("variant");
  });

  it("signs and verifies a ticket, rejecting tampering and expiry", () => {
    const visitor = "visitor-a";
    const hash = pseudonym(SECRET, visitor);
    const ticket = {
      experimentId: "exp-1",
      variantId: "variant",
      visitor: hash,
      goal: "signup",
      tenantId: "t1",
      assignmentId: "assignment-1",
      expires: Date.now() + 60_000,
    };
    const token = signTicket(ticket, SECRET);
    expect(verifyTicket(token, visitor, SECRET)?.variantId).toBe("variant");

    const [body, signature] = token.split(".");
    const forgedBody = Buffer.from(JSON.stringify({ ...ticket, variantId: "control" })).toString(
      "base64url",
    );
    expect(verifyTicket(`${forgedBody}.${signature}`, visitor, SECRET)).toBeNull();
    expect(verifyTicket(`${body}.${signature}`, "other-visitor", SECRET)).toBeNull();
    expect(verifyTicket(body, visitor, SECRET)).toBeNull();

    const expired = signTicket({ ...ticket, expires: Date.now() - 1000 }, SECRET);
    expect(verifyTicket(expired, visitor, SECRET)).toBeNull();
  });
});
