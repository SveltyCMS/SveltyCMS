/**
 * @file tests/unit/graphql/cost-analyzer-fragments.test.ts
 * @description Regression tests for fragment-aware GraphQL cost analysis.
 *
 * Before: fragment spreads were not counted as children of the field that used
 * them and a fragment's fields were counted once no matter how often it was
 * spread, so aliased selections through one fragment stayed far under budget.
 *
 * Features:
 * - Cost parity for fragment-free queries
 * - Fragment spreads cost per use
 * - Fragment bomb and cyclic fragments terminate and stay bounded
 */

import { describe, expect, it } from "vitest";
import { getIntrospectionQuery } from "graphql";
import { analyzeQueryCost, DEFAULT_MAX_COST } from "@src/routes/api/graphql/cost-analyzer";

describe("analyzeQueryCost — fragment expansion", () => {
  it("keeps the existing cost model for fragment-free queries", () => {
    expect(analyzeQueryCost("{ ping }").cost).toBe(1);
    // object field: 10 × 2 children + 2 scalar leaves
    expect(analyzeQueryCost("{ postsParity { title body } }").cost).toBe(22);
  });

  it("counts fragment fields as children of the field that spreads them", () => {
    const query = `
      query CostChild { postsChild { ...F } }
      fragment F on Post { x y z }
    `;
    // 10 × 3 expanded children + 3 leaves
    expect(analyzeQueryCost(query).cost).toBe(33);
  });

  it("charges a fragment once per use, not once per definition", () => {
    const query = `
      query CostTwice { a: postsTwice { ...F } b: postsTwice { ...F } }
      fragment F on Post { x y z }
    `;
    expect(analyzeQueryCost(query).cost).toBe(66);
  });

  it("rejects aliased selections that only looked cheap when fragments were counted once", () => {
    const aliases = Array.from({ length: 60 }, (_, i) => `a${i}: postsAlias { ...F }`).join(" ");
    const fragmentFields = Array.from({ length: 10 }, (_, i) => `f${i}`).join(" ");
    const query = `query CostAlias { ${aliases} } fragment F on Post { ${fragmentFields} }`;

    // Old model: 60 × 10 + 10 = 610 (under budget). Real work: 60 × (100 + 10).
    const result = analyzeQueryCost(query);
    expect(result.allowed).toBe(false);
    expect(result.cost).toBeGreaterThan(DEFAULT_MAX_COST);
  });

  it("expands inline fragments into the parent's children", () => {
    const query = "query CostInline { postsInline { ... on Post { x y } z } }";
    // 10 × 3 children + 3 leaves
    expect(analyzeQueryCost(query).cost).toBe(33);
  });

  it("stops a fragment bomb at the budget instead of expanding it", () => {
    const depth = 28;
    const fragments = Array.from(
      { length: depth },
      (_, i) => `fragment F${i} on Post { ...F${i + 1} ...F${i + 1} }`,
    ).join("\n");
    const query = `query CostBomb { postsBomb { ...F0 } }\n${fragments}\nfragment F${depth} on Post { id }`;

    const started = performance.now();
    const result = analyzeQueryCost(query);
    const elapsed = performance.now() - started;

    expect(result.allowed).toBe(false);
    expect(result.cost).toBeGreaterThan(DEFAULT_MAX_COST);
    // 2^28 leaf visits if expanded naively; the budget exit keeps it to a handful.
    expect(elapsed).toBeLessThan(250);
  });

  it("does not loop on cyclic fragments", () => {
    const query = `
      query CostCycle { tCycle { ...A } }
      fragment A on T { ...B x }
      fragment B on T { ...A y }
    `;
    const result = analyzeQueryCost(query);
    expect(Number.isFinite(result.cost)).toBe(true);
    expect(result.allowed).toBe(true);
  });

  it("ignores spreads of undefined fragments (validation rejects them later)", () => {
    const result = analyzeQueryCost("query CostUnknown { postsUnknown { ...Missing a } }");
    expect(result.cost).toBe(11);
  });

  it("exempts pure introspection queries only when exemptIntrospection is enabled", () => {
    const query = getIntrospectionQuery();
    const blocked = analyzeQueryCost(query, DEFAULT_MAX_COST, { exemptIntrospection: false });
    expect(blocked.cost).toBeGreaterThan(0);

    const exempt = analyzeQueryCost(query, DEFAULT_MAX_COST, { exemptIntrospection: true });
    expect(exempt.allowed).toBe(true);
    expect(exempt.cost).toBe(0);
  });

  it("still charges mixed introspection + data queries", () => {
    const result = analyzeQueryCost(`
      query MixedCost {
        __schema { types { name } }
        posts { title body }
      }
    `);
    expect(result.cost).toBeGreaterThan(0);
  });

  it("honours an explicit budget", () => {
    const query = "query CostBudget { postsBudget { a b c } }";
    expect(analyzeQueryCost(query, 100).allowed).toBe(true);
    expect(analyzeQueryCost("query CostBudget2 { postsBudget { a b c } }", 20).allowed).toBe(false);
  });
});
