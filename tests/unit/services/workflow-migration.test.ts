/**
 * @file tests/unit/services/workflow-migration.test.ts
 * @description Unit tests for the pure instance-migration planner.
 *
 * A definition edit replaces `states`/`transitions` in one write while enrolled
 * entries keep their stage id. These cases pin the mapping policy that keeps
 * those entries publishable (or stops and reports them), without touching a DB.
 */
import { describe, expect, it } from "vitest";
import type { WorkflowDefinition, WorkflowInstance } from "@src/types/workflow-types";
import {
  WORKFLOW_NEEDS_MIGRATION,
  isDeadEndStage,
  migrationHistoryEntry,
  migrationOrigin,
  planDefinitionMigration,
  planInstanceStateMigration,
} from "@src/services/background/workflow-migration";

const definition = (
  states: Array<Record<string, unknown>>,
  transitions: Array<Record<string, unknown>>,
): WorkflowDefinition =>
  ({
    _id: "wf",
    collectionId: "posts",
    name: "Posts",
    states,
    transitions,
  }) as unknown as WorkflowDefinition;

const V1 = definition(
  [
    { id: "draft", label: "Draft", isInitial: true },
    { id: "review", label: "In review" },
    { id: "published", label: "Published", isFinal: true },
  ],
  [
    { id: "t-submit", from: "draft", to: "review" },
    { id: "t-publish", from: "review", to: "published" },
  ],
);

const instance = (currentState: string, history: unknown[] = []): WorkflowInstance =>
  ({
    _id: "wi-1",
    entryId: "entry-1",
    collectionId: "posts",
    currentState,
    history,
  }) as unknown as WorkflowInstance;

describe("planInstanceStateMigration", () => {
  it("leaves the entry alone while its stage still exists", () => {
    const plan = planInstanceStateMigration({
      previous: V1,
      next: V1,
      currentState: "review",
    });
    expect(plan.kind).toBe("unchanged");
  });

  it("follows a re-issued stage id through its unchanged label", () => {
    // Builders re-create stages on save, so the id changes and only the label
    // survives — the entry must follow the step, not be stranded.
    const next = definition(
      [
        { id: "draft", label: "Draft", isInitial: true },
        { id: "review-v2", label: "In review" },
        { id: "published", label: "Published", isFinal: true },
      ],
      [
        { id: "t-submit2", from: "draft", to: "review-v2" },
        { id: "t-publish2", from: "review-v2", to: "published" },
      ],
    );
    const plan = planInstanceStateMigration({
      previous: V1,
      next,
      currentState: "review",
    });
    expect(plan).toEqual({
      kind: "mapped",
      fromState: "review",
      toState: "review-v2",
      via: "label",
    });
  });

  it("flags a removed stage instead of silently blocking the entry", () => {
    const next = definition(
      [
        { id: "draft", label: "Draft", isInitial: true },
        { id: "published", label: "Published", isFinal: true },
      ],
      [{ id: "t-pub", from: "draft", to: "published" }],
    );
    const plan = planInstanceStateMigration({ previous: V1, next, currentState: "review" });
    expect(plan).toEqual({
      kind: "needs-migration",
      fromState: "review",
      reason: "stage-removed",
    });

    const trail = migrationHistoryEntry(
      plan as Extract<typeof plan, { kind: "needs-migration" }>,
      "u-admin",
      1_700_000_000_000,
    );
    expect(trail.toState).toBe(WORKFLOW_NEEDS_MIGRATION);
    expect(trail.fromState).toBe("review");
    expect(trail.comment).toContain("no longer exists");
  });

  it("refuses to guess when two stages share the old label", () => {
    const next = definition(
      [
        { id: "draft", label: "Draft", isInitial: true },
        { id: "review-a", label: "In review" },
        { id: "review-b", label: "In review" },
        { id: "published", label: "Published", isFinal: true },
      ],
      [
        { id: "t-a", from: "draft", to: "review-a" },
        { id: "t-b", from: "review-a", to: "published" },
      ],
    );
    const plan = planInstanceStateMigration({ previous: V1, next, currentState: "review" });
    expect(plan).toEqual({
      kind: "needs-migration",
      fromState: "review",
      reason: "ambiguous-label",
    });
  });

  it("treats a still-existing dead-end stage as unmappable", () => {
    const next = definition(
      [
        { id: "draft", label: "Draft", isInitial: true },
        { id: "review", label: "In review" },
        { id: "published", label: "Published", isFinal: true },
      ],
      [{ id: "t-submit", from: "draft", to: "review" }],
    );
    const plan = planInstanceStateMigration({ previous: V1, next, currentState: "review" });
    // The stage exists but nothing leaves it: leaving the entry there would
    // recreate the exact "0 transitions" dead end the migration exists to fix.
    expect(plan).toEqual({ kind: "needs-migration", fromState: "review", reason: "dead-end" });
  });

  it("restores a flagged entry once its origin stage is back", () => {
    const history = [
      { fromState: "draft", toState: "review", userId: "u1", timestamp: 1 },
      {
        fromState: "review",
        toState: WORKFLOW_NEEDS_MIGRATION,
        userId: "u2",
        timestamp: 2,
        comment: "workflow migration",
      },
    ];
    const restored = definition(
      [
        { id: "draft", label: "Draft", isInitial: true },
        { id: "review", label: "In review" },
        { id: "published", label: "Published", isFinal: true },
      ],
      [
        { id: "t-submit", from: "draft", to: "review" },
        { id: "t-publish", from: "review", to: "published" },
      ],
    );
    const plan = planInstanceStateMigration({
      previous: null,
      next: restored,
      currentState: WORKFLOW_NEEDS_MIGRATION,
      originState: migrationOrigin({ history } as Pick<WorkflowInstance, "history">),
    });
    expect(plan).toEqual({
      kind: "mapped",
      fromState: WORKFLOW_NEEDS_MIGRATION,
      toState: "review",
      via: "id",
    });
  });

  it("reads the origin stage out of a JSON string trail (SQL TEXT path)", () => {
    const history = JSON.stringify([
      { fromState: "draft", toState: "review", userId: "u1", timestamp: 1 },
      {
        fromState: "review",
        toState: WORKFLOW_NEEDS_MIGRATION,
        userId: "u2",
        timestamp: 2,
      },
    ]);
    expect(migrationOrigin({ history } as unknown as Pick<WorkflowInstance, "history">)).toBe(
      "review",
    );
  });

  it("flags an instance sitting in a stage no definition ever had", () => {
    const plan = planInstanceStateMigration({
      previous: null,
      next: V1,
      currentState: "ghost",
    });
    expect(plan).toEqual({
      kind: "needs-migration",
      fromState: "ghost",
      reason: "unknown-stage",
    });
  });
});

describe("isDeadEndStage", () => {
  it("is false for final stages and for stages with an outgoing step", () => {
    const states = V1.states as Array<{ id: string; isFinal?: boolean }>;
    expect(isDeadEndStage(V1, states[2] as never)).toBe(false);
    expect(isDeadEndStage(V1, states[0] as never)).toBe(false);
  });
});

describe("planDefinitionMigration", () => {
  it("plans every instance of a definition change independently", () => {
    const next = definition(
      [
        { id: "draft", label: "Draft", isInitial: true },
        { id: "review-v2", label: "In review" },
        { id: "published", label: "Published", isFinal: true },
      ],
      [
        { id: "t-submit2", from: "draft", to: "review-v2" },
        { id: "t-publish2", from: "review-v2", to: "published" },
      ],
    );
    const planned = planDefinitionMigration([instance("draft"), instance("review")], V1, next);
    expect(planned.map((entry) => entry.plan.kind)).toEqual(["unchanged", "mapped"]);
  });
});
