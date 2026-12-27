/**
 * @file tests/unit/plugins/ab-testing.test.ts
 * @description A/B Testing plugin — assignment, consent, placement registry,
 * adapter-portable ledger, guardrail metrics, settings, statistics and public
 * render-path variant resolution.
 *
 * ### Features:
 * - deterministic sticky assignment, audience eligibility and HMAC-signed tickets
 * - consent gate and the zero-cost idle placement registry
 * - adapter-portable ledger (`crud.*` contract) with sticky, tenant-scoped rows
 * - bounded per-arm guardrail metrics with nearest-rank p95
 * - safe settings normalisation and range clamping
 * - always-valid sequential statistics, SRM, sample-size planning, CUPED and guardrails
 * - public render path: enablement → consent → cached placement load → sticky assignment
 * - disabled plugin and absent consent short-circuit before any DB lookup
 * - preview / draft / signed-in loads never resolve a variant
 * - per-tenant isolation, idle placement DB-free once tenant loaded, payload sanitization
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IDBAdapter } from "@src/databases/db-interface";
import {
  assignVariant,
  bucketOf,
  isEligible,
  pseudonym,
  signTicket,
  verifyTicket,
  type AbExperiment,
} from "@src/plugins/ab-testing/assignment";
import { AB_CONSENT_COOKIE, hasAbConsent, isConsentGranted } from "@src/plugins/ab-testing/consent";
import { PlacementRegistry } from "@src/plugins/ab-testing/placement-registry";
import {
  AB_ASSIGNMENTS_COLLECTION,
  AB_EVENTS_COLLECTION,
  findAssignment,
  recordAssignment,
  recordGoal,
  tallyExperiment,
} from "@src/plugins/ab-testing/ledger";
import { GuardrailMetrics } from "../../../src/plugins/ab-testing/metrics";
import { DEFAULT_AB_SETTINGS, normalizeAbSettings } from "../../../src/plugins/ab-testing/settings";
import {
  adjustedVariance,
  confidenceSequence,
  cupedTheta,
  guardrailDecision,
  logGamma,
  postVariance,
  sampleSizePerArm,
  srmPValue,
  summarizeSequential,
  type CupedPair,
  type VariantSample,
} from "@src/plugins/ab-testing/stats";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  pluginGet: vi.fn(),
  getPluginState: vi.fn(),
  getDecryptedSettings: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  dbAdapter: null,
  getDb: mocks.getDb,
}));

vi.mock("@src/plugins/registry", () => ({
  pluginRegistry: {
    get: mocks.pluginGet,
    getPluginState: mocks.getPluginState,
    getDecryptedSettings: mocks.getDecryptedSettings,
  },
}));

import { resolveRenderVariant } from "@src/plugins/ab-testing/index.server";
import {
  loadSiteAbVariant,
  shouldResolveAbVariant,
  toSiteAbVariant,
} from "@src/services/site/ab-render.server";

describe("ab-testing-assignment", () => {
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
});

describe("ab-testing-consent-registry", () => {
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
});

describe("ab-testing-ledger", () => {
  type Row = Record<string, unknown>;

  function fakeDb(): IDBAdapter {
    const store = new Map<string, Map<string, Row>>();
    let seq = 0;
    const collection = (name: string): Map<string, Row> => {
      let map = store.get(name);
      if (!map) {
        map = new Map();
        store.set(name, map);
      }
      return map;
    };
    const matches = (row: Row, filter: Row): boolean =>
      Object.entries(filter).every(([key, value]) => row[key] === value);

    const crud = {
      findOne: async (name: string, filter: Row) => {
        for (const row of collection(name).values()) {
          if (matches(row, filter)) return { success: true, data: row };
        }
        return { success: true, data: null };
      },
      findMany: async (name: string, filter: Row, options?: { limit?: number }) => {
        const rows = [...collection(name).values()].filter((row) => matches(row, filter));
        return { success: true, data: rows.slice(0, options?.limit ?? rows.length) };
      },
      findById: async (name: string, id: string, options?: { tenantId?: string }) => {
        const row = collection(name).get(String(id)) ?? null;
        if (row && options?.tenantId && row.tenantId !== options.tenantId) {
          return { success: true, data: null };
        }
        return { success: true, data: row };
      },
      insert: async (name: string, data: Row) => {
        const id = `id-${++seq}`;
        const row: Row = { _id: id, createdAt: "2026-01-01T00:00:00.000Z", ...data };
        collection(name).set(id, row);
        return { success: true, data: row };
      },
    };

    return { crud } as unknown as IDBAdapter;
  }

  const variants = [
    { id: "control", weight: 50 },
    { id: "variant", weight: 50 },
  ];

  describe("ab-testing ledger", () => {
    it("is sticky: a second assignment returns the first row", async () => {
      const db = fakeDb();
      const first = await recordAssignment(db, {
        tenantId: "t1",
        experimentId: "exp-1",
        variantId: "control",
        visitorId: "visitor-hash",
      });
      const second = await recordAssignment(db, {
        tenantId: "t1",
        experimentId: "exp-1",
        variantId: "variant",
        visitorId: "visitor-hash",
      });
      expect(first).not.toBeNull();
      expect(second?._id).toBe(first!._id);
      expect(second?.variantId).toBe("control");
    });

    it("is tenant-scoped", async () => {
      const db = fakeDb();
      await recordAssignment(db, {
        tenantId: "t1",
        experimentId: "exp-1",
        variantId: "control",
        visitorId: "v",
      });
      expect(await findAssignment(db, "t2", "exp-1", "v")).toBeNull();
      expect(await findAssignment(db, "t1", "exp-1", "v")).not.toBeNull();
    });

    it("records a goal once per assignment and goal", async () => {
      const db = fakeDb();
      const assignment = await recordAssignment(db, {
        tenantId: "t1",
        experimentId: "exp-1",
        variantId: "variant",
        visitorId: "v",
      });
      const id = String(assignment!._id);
      expect(await recordGoal(db, { tenantId: "t1", assignmentId: id, goal: "signup" })).toBe(true);
      // Duplicate is a no-op success.
      expect(await recordGoal(db, { tenantId: "t1", assignmentId: id, goal: "signup" })).toBe(true);

      const tally = await tallyExperiment(db, "t1", "exp-1", variants);
      const variant = tally.find((s) => s.id === "variant");
      expect(variant?.visitors).toBe(1);
      expect(variant?.convertedVisitors).toBe(1);
    });

    it("rejects a goal for an assignment outside the tenant or missing", async () => {
      const db = fakeDb();
      expect(
        await recordGoal(db, { tenantId: "t1", assignmentId: "missing", goal: "signup" }),
      ).toBe(false);

      const assignment = await recordAssignment(db, {
        tenantId: "t1",
        experimentId: "exp-1",
        variantId: "control",
        visitorId: "v",
      });
      const id = String(assignment!._id);
      expect(await recordGoal(db, { tenantId: "t2", assignmentId: id, goal: "signup" })).toBe(
        false,
      );
    });

    it("tallies unique visitors and converted visitors per variant", async () => {
      const db = fakeDb();
      const a = await recordAssignment(db, {
        tenantId: "t1",
        experimentId: "exp-2",
        variantId: "control",
        visitorId: "c1",
      });
      await recordAssignment(db, {
        tenantId: "t1",
        experimentId: "exp-2",
        variantId: "control",
        visitorId: "c2",
      });
      await recordAssignment(db, {
        tenantId: "t1",
        experimentId: "exp-2",
        variantId: "variant",
        visitorId: "v1",
      });
      await recordGoal(db, { tenantId: "t1", assignmentId: String(a!._id), goal: "signup" });
      // Same visitor converting twice must count once.
      await recordGoal(db, { tenantId: "t1", assignmentId: String(a!._id), goal: "purchase" });

      const tally = await tallyExperiment(db, "t1", "exp-2", variants);
      expect(tally.find((s) => s.id === "control")).toMatchObject({
        visitors: 2,
        convertedVisitors: 1,
      });
      expect(tally.find((s) => s.id === "variant")).toMatchObject({
        visitors: 1,
        convertedVisitors: 0,
      });
      // The collection constants are the portable names.
      expect(AB_ASSIGNMENTS_COLLECTION.startsWith("plugin_ab-testing_")).toBe(true);
      expect(AB_EVENTS_COLLECTION.startsWith("plugin_ab-testing_")).toBe(true);
    });
  });
});

describe("ab-testing-metrics", () => {
  describe("ab-testing guardrail metrics", () => {
    it("tallies requests and errors per arm", () => {
      const metrics = new GuardrailMetrics();
      metrics.record("exp", "control", 10, false);
      metrics.record("exp", "control", 20, true);
      metrics.record("exp", "variant", 30, false);

      expect(metrics.snapshot("exp", "control")).toMatchObject({ requests: 2, errors: 1 });
      expect(metrics.snapshot("exp", "variant")).toMatchObject({ requests: 1, errors: 0 });
      expect(metrics.snapshot("exp", "missing")).toEqual({ errors: 0, requests: 0, p95Ms: 0 });
    });

    it("computes a nearest-rank p95 from the retained window", () => {
      const metrics = new GuardrailMetrics();
      for (let i = 1; i <= 20; i += 1) metrics.record("exp", "v", i, false);
      expect(metrics.snapshot("exp", "v").p95Ms).toBe(19);
    });

    it("clears one experiment without touching another", () => {
      const metrics = new GuardrailMetrics();
      metrics.record("exp-a", "v", 5, false);
      metrics.record("exp-b", "v", 5, false);
      metrics.clearExperiment("exp-a");

      expect(metrics.snapshot("exp-a", "v").requests).toBe(0);
      expect(metrics.snapshot("exp-b", "v").requests).toBe(1);
    });

    it("stays bounded across many arms", () => {
      const metrics = new GuardrailMetrics();
      for (let i = 0; i < 5000; i += 1) metrics.record(`exp-${i}`, "v", 1, false);

      expect(metrics.snapshot("exp-0", "v").requests).toBe(0);
      expect(metrics.snapshot("exp-4999", "v").requests).toBe(1);
    });
  });
});

describe("ab-testing-settings", () => {
  describe("ab-testing settings", () => {
    it("falls back to defaults for missing or malformed input", () => {
      expect(normalizeAbSettings(null)).toEqual(DEFAULT_AB_SETTINGS);
      expect(normalizeAbSettings(undefined)).toEqual(DEFAULT_AB_SETTINGS);
      expect(normalizeAbSettings("nope")).toEqual(DEFAULT_AB_SETTINGS);
      expect(normalizeAbSettings([])).toEqual(DEFAULT_AB_SETTINGS);
    });

    it("clamps values to the ranges the declaration advertises", () => {
      const settings = normalizeAbSettings({
        defaultAlpha: 5,
        latencyTolerance: 0.5,
        errorDelta: -1,
        consentCookieName: "  my-consent  ",
      });
      expect(settings.defaultAlpha).toBe(0.2);
      expect(settings.latencyTolerance).toBe(1);
      expect(settings.errorDelta).toBe(0);
      expect(settings.consentCookieName).toBe("my-consent");
    });

    it("keeps valid values unchanged", () => {
      const settings = normalizeAbSettings({
        defaultAlpha: 0.01,
        latencyTolerance: 1.5,
        errorDelta: 0.05,
      });
      expect(settings.defaultAlpha).toBe(0.01);
      expect(settings.latencyTolerance).toBe(1.5);
      expect(settings.errorDelta).toBe(0.05);
      expect(settings.consentCookieName).toBe(DEFAULT_AB_SETTINGS.consentCookieName);
    });
  });
});

describe("ab-testing-stats", () => {
  /** Deterministic PRNG so the simulation is reproducible. */
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  describe("ab-testing statistics", () => {
    it("computes logGamma at known points", () => {
      expect(logGamma(1)).toBeCloseTo(0, 10);
      expect(logGamma(2)).toBeCloseTo(0, 10);
      expect(logGamma(0.5)).toBeCloseTo(Math.log(Math.sqrt(Math.PI)), 10);
    });

    it("confidence sequence contains the MLE and narrows with more data", () => {
      const small = confidenceSequence(5, 10, 1, 0.05);
      const large = confidenceSequence(500, 1000, 1, 0.05);
      expect(small).not.toBeNull();
      expect(large).not.toBeNull();
      expect(small!.lower).toBeLessThanOrEqual(0.5);
      expect(small!.upper).toBeGreaterThanOrEqual(0.5);
      expect(large!.upper - large!.lower).toBeLessThan(small!.upper - small!.lower);
    });

    it("is always-valid: repeated peeking of two identical arms rarely crosses zero", () => {
      // Twelve independent two-arm streams is 12 × peeks tests of the
      // simultaneous difference interval; alpha = 0.05 must cover all of them.
      const alpha = 0.05;
      const trials = 300;
      const maxSamples = 200;
      const peekEvery = 10;
      let falsePositives = 0;
      const rng = mulberry32(0xabc123);

      for (let trial = 0; trial < trials; trial++) {
        let controlS = 0;
        let controlN = 0;
        let variantS = 0;
        let variantN = 0;
        for (let i = 1; i <= maxSamples; i++) {
          // Both arms drawn from the SAME p = 0.5 — any "winner" is a false positive.
          if (rng() < 0.5) controlS++;
          if (rng() < 0.5) variantS++;
          controlN++;
          variantN++;
          if (i % peekEvery !== 0) continue;
          const samples: VariantSample[] = [
            { id: "control", weight: 50, visitors: controlN, convertedVisitors: controlS },
            { id: "variant", weight: 50, visitors: variantN, convertedVisitors: variantS },
          ];
          const report = summarizeSequential(samples, alpha);
          if (report?.comparisons.some((c) => c.significant)) {
            falsePositives++;
            break;
          }
        }
      }

      const rate = falsePositives / trials;
      expect(rate).toBeLessThanOrEqual(alpha + 0.03);
    });

    it("detects a real difference once the evidence is strong", () => {
      const report = summarizeSequential(
        [
          { id: "control", weight: 50, visitors: 5000, convertedVisitors: 500 },
          { id: "variant", weight: 50, visitors: 5000, convertedVisitors: 800 },
        ],
        0.05,
      );
      expect(report).not.toBeNull();
      const variant = report!.comparisons.find((c) => c.id === "variant");
      expect(variant?.significant).toBe(true);
      expect(variant?.difference).toBeGreaterThan(0);
    });

    it("SRM flags imbalanced splits and passes balanced ones", () => {
      expect(srmPValue([100, 100], [0.5, 0.5])).toBeGreaterThan(0.9);
      expect(srmPValue([200, 50], [0.5, 0.5])!).toBeLessThan(0.01);
      expect(srmPValue([0, 10], [0, 1])).toBeGreaterThan(0.5);
      expect(srmPValue([10, 0], [0, 1])).toBe(0);
      expect(srmPValue([1], [1])).toBeNull();
    });

    it("plans a fixed-horizon sample size close to Fleiss", () => {
      // 10% → 12%, α=0.05, power=0.8, even split is ~3,841 per arm.
      const n = sampleSizePerArm(0.1, 0.12);
      expect(n).toBeGreaterThan(3600);
      expect(n).toBeLessThan(4100);
    });

    it("CUPED reduces post-outcome variance", () => {
      const pairs: CupedPair[] = Array.from({ length: 400 }, (_, i) => {
        const pre = i % 37;
        const post = pre * 0.8 + ((i * 13) % 11);
        return { pre, post };
      });
      const theta = cupedTheta(pairs);
      const globalPreMean = pairs.reduce((sum, p) => sum + p.pre, 0) / pairs.length;
      const raw = postVariance(pairs);
      const adjusted = adjustedVariance(pairs, theta, globalPreMean);
      expect(theta).toBeGreaterThan(0);
      expect(adjusted).not.toBeNull();
      expect(adjusted!).toBeLessThan(raw!);
    });

    it("guardrail pauses on a clearly worse error rate or p95", () => {
      const errorBreach = guardrailDecision({
        control: { errors: 5, requests: 2000, p95Ms: 100 },
        variant: { errors: 120, requests: 2000, p95Ms: 100 },
        latencyTolerance: 1.2,
      });
      expect(errorBreach.pause).toBe(true);

      const latencyBreach = guardrailDecision({
        control: { errors: 5, requests: 2000, p95Ms: 100 },
        variant: { errors: 5, requests: 2000, p95Ms: 180 },
        latencyTolerance: 1.2,
      });
      expect(latencyBreach.pause).toBe(true);

      const healthy = guardrailDecision({
        control: { errors: 5, requests: 2000, p95Ms: 100 },
        variant: { errors: 4, requests: 2000, p95Ms: 105 },
        latencyTolerance: 1.2,
      });
      expect(healthy.pause).toBe(false);
    });

    it("guardrail honours the configured absolute error gap", () => {
      // A wide confidence bound (tiny alpha) cannot fire, so only errorDelta can.
      const breach = guardrailDecision({
        control: { errors: 1, requests: 100, p95Ms: 10 },
        variant: { errors: 10, requests: 100, p95Ms: 10 },
        latencyTolerance: 1.2,
        errorDelta: 0.02,
        alpha: 1e-6,
      });
      expect(breach.pause).toBe(true);
      expect(breach.reasons.join(" ")).toContain("points above control");

      const withinTolerance = guardrailDecision({
        control: { errors: 1, requests: 100, p95Ms: 10 },
        variant: { errors: 2, requests: 100, p95Ms: 10 },
        latencyTolerance: 1.2,
        errorDelta: 0.05,
        alpha: 1e-6,
      });
      expect(withinTolerance.pause).toBe(false);
    });
  });
});

describe("ab-testing-render", () => {
  interface ExperimentRow {
    _id: string;
    tenantId: string;
    status: string;
    placements: string[];
    goal: string;
    windowDays: number;
    variants: { id: string; label: string; weight: number; content?: unknown }[];
  }

  function experimentRow(input: {
    _id: string;
    tenantId: string;
    content?: unknown;
  }): ExperimentRow {
    return {
      _id: input._id,
      tenantId: input.tenantId,
      status: "active",
      placements: ["home"],
      goal: "signup",
      windowDays: 7,
      variants: [
        { id: "control", label: "Control", weight: 50, content: input.content },
        { id: "variant", label: "Variant", weight: 50 },
      ],
    };
  }

  /** DB stub scoped by the filter's tenantId, so tenant isolation is real. */
  function fakeDbByTenant(rowsByTenant: Record<string, ExperimentRow[]>) {
    return {
      crud: {
        findMany: vi.fn(
          async (
            _collection: string,
            filter: { tenantId: string },
          ): Promise<{ success: boolean; data: ExperimentRow[] }> => ({
            success: true,
            data: rowsByTenant[filter.tenantId] ?? [],
          }),
        ),
      },
    };
  }

  function cookiesWith(map: Record<string, string | undefined> = {}) {
    return {
      get: (name: string) => map[name],
      set: vi.fn(),
    };
  }

  const CONSENT = { "ab-consent": "yes" };

  describe("ab-testing render variant", () => {
    beforeEach(() => {
      mocks.getDb.mockReset();
      mocks.pluginGet.mockReset();
      mocks.getPluginState.mockReset();
      mocks.getDecryptedSettings.mockReset();

      mocks.pluginGet.mockReturnValue({ metadata: { id: "ab-testing", enabled: true } });
      mocks.getPluginState.mockResolvedValue({ enabled: true });
      mocks.getDecryptedSettings.mockResolvedValue({ consentCookieName: "ab-consent" });
    });

    it("returns null when the plugin is disabled for the tenant", async () => {
      mocks.getPluginState.mockResolvedValue({ enabled: false });
      mocks.getDb.mockReturnValue(fakeDbByTenant({}));

      const result = await resolveRenderVariant({
        tenantId: "tenant-disabled",
        placement: "home",
        visitorId: "visitor-1",
        cookies: cookiesWith(CONSENT),
      });

      expect(result).toBeNull();
      expect(mocks.getDb).not.toHaveBeenCalled();
    });

    it("returns null when consent is absent", async () => {
      mocks.getDb.mockReturnValue(fakeDbByTenant({}));

      const result = await resolveRenderVariant({
        tenantId: "tenant-consent",
        placement: "home",
        visitorId: "visitor-1",
        cookies: cookiesWith({}),
      });

      expect(result).toBeNull();
      expect(mocks.getDb).not.toHaveBeenCalled();
    });

    it("never resolves a variant for preview, draft or signed-in requests", async () => {
      expect(shouldResolveAbVariant({ isPreview: true, isDraft: false, signedIn: false })).toBe(
        false,
      );
      expect(shouldResolveAbVariant({ isPreview: false, isDraft: true, signedIn: false })).toBe(
        false,
      );
      expect(shouldResolveAbVariant({ isPreview: false, isDraft: false, signedIn: true })).toBe(
        false,
      );
      expect(shouldResolveAbVariant({ isPreview: false, isDraft: false, signedIn: false })).toBe(
        true,
      );

      mocks.getDb.mockReturnValue(fakeDbByTenant({}));
      const cookies = cookiesWith(CONSENT);
      const setHeaders = vi.fn();

      for (const flags of [
        { isPreview: true, isDraft: false, signedIn: false },
        { isPreview: false, isDraft: true, signedIn: false },
        { isPreview: false, isDraft: false, signedIn: true },
      ]) {
        const variant = await loadSiteAbVariant({
          tenantId: "tenant-guard",
          placement: "home",
          ...flags,
          cookies: cookies as never,
          url: new URL("https://example.com/"),
          setHeaders,
        });
        expect(variant).toBeNull();
      }

      expect(mocks.getDb).not.toHaveBeenCalled();
      expect(cookies.set).not.toHaveBeenCalled();
      expect(setHeaders).not.toHaveBeenCalled();
    });

    it("never resolves tenant A's experiment for tenant B", async () => {
      const row = experimentRow({ _id: "exp-a", tenantId: "tenant-a" });
      mocks.getDb.mockReturnValue(fakeDbByTenant({ "tenant-a": [row] }));
      const cookies = cookiesWith(CONSENT);

      const forA = await resolveRenderVariant({
        tenantId: "tenant-a",
        placement: "home",
        visitorId: "visitor-42",
        cookies,
      });
      const forB = await resolveRenderVariant({
        tenantId: "tenant-b",
        placement: "home",
        visitorId: "visitor-42",
        cookies,
      });

      expect(forA?.experimentId).toBe("exp-a");
      expect(forB).toBeNull();
    });

    it("assigns the same variant to the same visitor across calls", async () => {
      const row = experimentRow({ _id: "exp-det", tenantId: "tenant-det" });
      mocks.getDb.mockReturnValue(fakeDbByTenant({ "tenant-det": [row] }));
      const cookies = cookiesWith(CONSENT);

      const first = await resolveRenderVariant({
        tenantId: "tenant-det",
        placement: "home",
        visitorId: "stable-visitor",
        cookies,
      });
      const second = await resolveRenderVariant({
        tenantId: "tenant-det",
        placement: "home",
        visitorId: "stable-visitor",
        cookies,
      });

      expect(first).not.toBeNull();
      expect(second?.experimentId).toBe(first?.experimentId);
      expect(second?.variantId).toBe(first?.variantId);
    });

    it("performs no database lookup on an idle placement once the tenant is loaded", async () => {
      const db = fakeDbByTenant({ "tenant-idle": [] });
      mocks.getDb.mockReturnValue(db);
      const input = {
        tenantId: "tenant-idle",
        placement: "home",
        visitorId: "visitor-idle",
        cookies: cookiesWith(CONSENT),
      };

      expect(await resolveRenderVariant(input)).toBeNull();
      expect(db.crud.findMany).toHaveBeenCalledTimes(1);

      // The registered ensure call is cached per tenant: an idle placement now
      // resolves from the in-memory registry with no further query.
      expect(await resolveRenderVariant(input)).toBeNull();
      expect(db.crud.findMany).toHaveBeenCalledTimes(1);
    });

    it("sanitizes richtext bodies and exposes metadata only on a shape mismatch", () => {
      const rendered = toSiteAbVariant({
        experimentId: "exp-1",
        variantId: "v1",
        goal: "signup",
        variant: {
          id: "v1",
          label: "Variant",
          weight: 100,
          content: {
            blocks: [{ type: "richtext", body: "<p>Hi</p><script>alert(1)</script>" }],
          },
        },
      });
      expect(rendered.content?.blocks?.[0]?.body).toContain("<p>Hi</p>");
      expect(rendered.content?.blocks?.[0]?.body).not.toContain("<script>");

      const mismatched = toSiteAbVariant({
        experimentId: "exp-2",
        variantId: "v2",
        goal: "signup",
        variant: { id: "v2", label: "Variant", weight: 100, content: "plain string" },
      });
      expect(mismatched.variantId).toBe("v2");
      expect(mismatched.content).toBeUndefined();
    });
  });
});
