/**
 * @file tests/integration/workflow-transition-concurrency.test.ts
 * @description Concurrency probe for the workflow transition CAS on a real engine.
 *
 * Two reviewers deciding the same entry at the same time used to be a
 * read-modify-write: the last writer won, so one committed decision vanished
 * from `workflow_instances.history` while its audit entry stayed. This probe
 * drives `WorkflowService.transition` against a provisioned adapter and fires
 * two concurrent decisions per round, 50 rounds per phase, then checks the row:
 *
 * - phase 1 (conflicting decisions: approve vs. send back) — exactly one decision
 *   commits per round and the other is refused with 409 `WORKFLOW_CONFLICT`;
 * - phase 2 (both decisions legal: publish directly vs. approve) — the loser
 *   re-reads and commits too when its target is still reachable, so both
 *   decisions appear in the trail; when it is no longer reachable it gets 409;
 * - in every round: committed decisions == history entries (nothing lost), and
 *   the trail is a legal chain (`history[i].fromState === history[i-1].toState`).
 *
 * Set `PROBE_VERBOSE=1` to print one line per round.
 */
import "../../src/utils/v8-shim";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, unlinkSync } from "node:fs";
import type { IDBAdapter } from "@src/databases/db-interface";
import { setGlobal } from "@utils/native-utils";
import { workflowService } from "@src/services/background/workflow-service";
import type { DatabaseId } from "@src/databases/db-interface";
import type { Role, User } from "@src/databases/auth/types";

// Zero-mock: the service resolves `dbAdapter` through the same global adapter
// slot the boot sequence fills, so the probe exercises the real adapter stack.
const GLOBAL_ADAPTER_KEY = "__DB_ADAPTER_INSTANCE__";
const GLOBAL_BOOT_PHASE_KEY = "__BOOT_PHASE__";
const GLOBAL_INIT_PROMISE_KEY = "__DB_INIT_PROMISE__";

const holder: { db: IDBAdapter | null } = { db: null };

const DB_DIR = "config/test-database";
const DB_PATH = `${DB_DIR}/workflow-cas-probe.sqlite`;
const TENANT = "probe-tenant";
const COLLECTION = "posts";
const ROUNDS = 50;

const ROLE_EDITOR: Role = {
  _id: "editor" as DatabaseId,
  name: "Editor",
  isAdmin: false,
  permissions: ["collections:read", "collections:update", "workflow:transition"],
} as Role;
const ROLE_REVIEWER: Role = {
  _id: "reviewer" as DatabaseId,
  name: "Reviewer",
  isAdmin: false,
  permissions: ["collections:read", "workflow:transition"],
} as Role;

const actor = (id: string, role: Role): User =>
  ({
    _id: id as unknown as DatabaseId,
    role: String(role._id),
    isAdmin: false,
    email: `${id}@probe.dev`,
    permissions: [...(role.permissions ?? [])],
  }) as unknown as User;

const AUTHOR = actor("u-author", ROLE_EDITOR);
const REVIEWER_A = actor("u-reviewer-a", ROLE_REVIEWER);
const REVIEWER_B = actor("u-reviewer-b", ROLE_REVIEWER);

const DEFINITION = {
  _id: "wf-probe",
  tenantId: TENANT,
  collectionId: COLLECTION,
  name: "Probe workflow",
  gatePublication: true,
  states: [
    { id: "draft", label: "Draft", isInitial: true },
    { id: "review", label: "In review" },
    { id: "approved", label: "Approved" },
    { id: "published", label: "Published", isFinal: true },
  ],
  transitions: [
    { id: "t-submit", from: "draft", to: "review", label: "Submit" },
    {
      id: "t-approve",
      from: "review",
      to: "approved",
      label: "Approve",
      requiredRole: ["reviewer"],
    },
    {
      id: "t-send-back",
      from: "review",
      to: "draft",
      label: "Send back",
      requiredRole: ["reviewer"],
    },
    { id: "t-publish", from: "approved", to: "published", label: "Publish" },
    {
      id: "t-publish-direct",
      from: "review",
      to: "published",
      label: "Publish now",
      requiredRole: ["reviewer"],
    },
  ],
};

type Settlement = { ok: true } | { ok: false; status: number; code: string; message: string };

function settle(promise: Promise<unknown>): Promise<Settlement> {
  return promise.then(
    () => ({ ok: true }) as Settlement,
    (error: any) =>
      ({
        ok: false,
        status: Number(error?.status ?? 0),
        code: String(error?.code ?? ""),
        message: String(error?.message ?? error),
      }) as Settlement,
  );
}

async function readInstance(entryId: string): Promise<any> {
  const db = holder.db as IDBAdapter;
  const result = await db.crud.findMany(
    "workflow_instances",
    { entryId, collectionId: COLLECTION } as any,
    { tenantId: TENANT as unknown as DatabaseId, bypassCache: true } as any,
  );
  const row = (result as any)?.data?.[0];
  if (!row) throw new Error(`no workflow instance for ${entryId}`);
  return row;
}

/** Enrol + submit, so the entry sits in `review` before the two decisions fire. */
async function seedInReview(entryId: string) {
  await workflowService.transition(
    entryId,
    "draft",
    AUTHOR,
    [ROLE_EDITOR],
    TENANT,
    undefined,
    undefined,
    COLLECTION,
  );
  await workflowService.transition(entryId, "review", AUTHOR, [ROLE_EDITOR], TENANT);
}

type RoundOutcome = {
  phase: string;
  results: Settlement[];
  history: any[];
  state: string;
};

const outcomes: RoundOutcome[] = [];
let db: IDBAdapter | null = null;

beforeAll(async () => {
  mkdirSync(DB_DIR, { recursive: true });
  try {
    unlinkSync(DB_PATH);
  } catch {}

  const { SQLiteAdapter } = await import("@src/databases/sqlite/sqlite-adapter");
  const adapter = new SQLiteAdapter() as unknown as IDBAdapter & {
    provision: () => Promise<void>;
  };
  const connected = await adapter.connect(DB_PATH);
  if (!(connected as any).success) {
    throw new Error(`probe DB connect failed: ${(connected as any).message}`);
  }
  await adapter.provision();
  holder.db = adapter;
  db = adapter;
  setGlobal(GLOBAL_ADAPTER_KEY, adapter);
  setGlobal(GLOBAL_BOOT_PHASE_KEY, "READY");
  setGlobal(GLOBAL_INIT_PROMISE_KEY, Promise.resolve({ adapter, auth: null }));

  const seeded = await adapter.crud.insert(
    "workflow_definitions",
    { ...DEFINITION } as any,
    { tenantId: TENANT as unknown as DatabaseId } as any,
  );
  if (!(seeded as any).success) {
    throw new Error(`seed workflow definition failed: ${(seeded as any).error?.message}`);
  }
  workflowService.invalidateWorkflowCache();
}, 120_000);

afterAll(async () => {
  if (db?.isConnected?.()) await db.disconnect();
  try {
    unlinkSync(DB_PATH);
  } catch {}
});

describe("workflow transition — CAS under concurrent reviewers", () => {
  it("keeps both decisions accounted for and the trail legal over 50 racy rounds per phase", async () => {
    expect(holder.db, "probe adapter must be provisioned").toBeTruthy();
    const verbose = process.env.PROBE_VERBOSE === "1";

    // ── Phase 1: conflicting decisions from the same state ──────────────
    for (let round = 1; round <= ROUNDS; round += 1) {
      const entryId = `p1-${round}`;
      await seedInReview(entryId);
      const [approve, sendBack] = await Promise.all([
        settle(
          workflowService.transition(entryId, "approved", REVIEWER_A, [ROLE_REVIEWER], TENANT),
        ),
        settle(
          workflowService.transition(entryId, "draft", REVIEWER_B, [ROLE_REVIEWER], TENANT, "no"),
        ),
      ]);
      const row = await readInstance(entryId);
      outcomes.push({
        phase: "conflicting",
        results: [approve, sendBack],
        history: row.history,
        state: row.currentState,
      });
      if (verbose) {
        console.log(
          `[p1] round=${round} approve=${approve.ok ? "committed" : approve.status} sendBack=${sendBack.ok ? "committed" : sendBack.status} history=${row.history.length} state=${row.currentState}`,
        );
      }
    }

    // ── Phase 2: two decisions that can BOTH stay legal ────────────────
    for (let round = 1; round <= ROUNDS; round += 1) {
      const entryId = `p2-${round}`;
      await seedInReview(entryId);
      // The approve call is issued first, so the publish call is the one that
      // loses the CAS and has to re-read — the path that must still record
      // BOTH decisions, because `approved -> published` stays reachable.
      const [approve, publishNow] = await Promise.all([
        settle(
          workflowService.transition(entryId, "approved", REVIEWER_B, [ROLE_REVIEWER], TENANT),
        ),
        settle(
          workflowService.transition(entryId, "published", REVIEWER_A, [ROLE_REVIEWER], TENANT),
        ),
      ]);
      const row = await readInstance(entryId);
      outcomes.push({
        phase: "both-legal",
        results: [publishNow, approve],
        history: row.history,
        state: row.currentState,
      });
      if (verbose) {
        console.log(
          `[p2] round=${round} publish=${publishNow.ok ? "committed" : publishNow.status} approve=${approve.ok ? "committed" : approve.status} history=${row.history.length} state=${row.currentState}`,
        );
      }
    }

    // ── Measurement ────────────────────────────────────────────────────
    let committed = 0;
    let conflicts = 0;
    let lost = 0;
    let historyMismatch = 0;
    let illegal = 0;
    let stateDisagrees = 0;
    let bothCommitRounds = 0;
    const other: string[] = [];

    for (const outcome of outcomes) {
      const successes = outcome.results.filter((result) => result.ok).length;
      const refused = outcome.results.filter(
        (result) => !result.ok && result.status === 409 && result.code === "WORKFLOW_CONFLICT",
      ).length;
      for (const result of outcome.results) {
        if (result.ok) committed += 1;
        else if (result.status === 409 && result.code === "WORKFLOW_CONFLICT") conflicts += 1;
        else other.push(`${result.status}/${result.code}: ${result.message}`);
      }
      if (outcome.phase === "both-legal") {
        if (successes === 2) bothCommitRounds += 1;
        // Engine-independent: whichever call wins, one decision must land. If
        // both were refused, a legal decision was swallowed.
        if (successes === 0) other.push(`no decision committed (${outcome.phase})`);
      }

      // Every enrolment writes one entry (draft); each committed decision adds
      // exactly one more. A shortfall is a lost decision; an excess is a phantom
      // history entry written for a refused 409 decision.
      const expectedEntries = 1 + successes;
      if (outcome.history.length !== expectedEntries) {
        historyMismatch += 1;
        lost += Math.max(0, expectedEntries - outcome.history.length);
      }
      for (let index = 1; index < outcome.history.length; index += 1) {
        if (outcome.history[index].fromState !== outcome.history[index - 1].toState) illegal += 1;
      }
      if (outcome.history.length) {
        const last = outcome.history[outcome.history.length - 1];
        if (last.toState !== outcome.state) stateDisagrees += 1;
      }
      if (refused > 1) other.push(`${refused} conflicts in one round`);
    }

    const totalRounds = outcomes.length;
    const totalDecisions = totalRounds * 2;
    // `bothCommitRounds` counts the rounds where the losing caller re-read and
    // still committed, so BOTH decisions sit in one legal trail. It is reported
    // rather than asserted: which of the two calls wins the CAS depends on the
    // engine's write scheduling. The deterministic proof of that path is the
    // unit case "records BOTH decisions when the other reviewer moved the entry
    // one step and the target is still reachable".
    const report = {
      rounds: totalRounds,
      roundsPerPhase: ROUNDS,
      decisions: totalDecisions,
      committed,
      conflicts,
      lost,
      historyMismatch,
      illegal,
      stateDisagrees,
      bothCommitRounds,
      unexpected: other.length,
    };
    console.log(`[probe] ${JSON.stringify(report)}`);

    expect(other, `unexpected refusals: ${other.slice(0, 5).join(" | ")}`).toHaveLength(0);
    // Nothing the service reported as committed may be missing from the trail,
    // no refused decision may append a phantom entry, and the trail may never
    // encode an impossible sequence.
    expect(lost).toBe(0);
    expect(historyMismatch).toBe(0);
    expect(illegal).toBe(0);
    expect(stateDisagrees).toBe(0);
    // Every decision is accounted for: committed to the row or refused as a
    // conflict — never silently swallowed.
    expect(committed + conflicts).toBe(totalDecisions);
    // Phase 1 is a genuine conflict by construction: exactly one winner commits
    // and the other decision is explicitly refused with 409 WORKFLOW_CONFLICT.
    const conflicting = outcomes.filter((o) => o.phase === "conflicting");
    expect(conflicting).toHaveLength(ROUNDS);
    expect(
      conflicting.filter((o) => {
        const winners = o.results.filter((r) => r.ok).length;
        const losers = o.results.filter(
          (r) => !r.ok && r.status === 409 && r.code === "WORKFLOW_CONFLICT",
        ).length;
        return winners === 1 && losers === 1;
      }),
    ).toHaveLength(ROUNDS);
    // Phase 2: either both legal decisions commit (0 conflicts) or one wins and
    // the other is refused with 409 WORKFLOW_CONFLICT — never zero winners.
    const bothLegal = outcomes.filter((o) => o.phase === "both-legal");
    expect(bothLegal).toHaveLength(ROUNDS);
    expect(
      bothLegal.filter((o) => {
        const winners = o.results.filter((r) => r.ok).length;
        const losers = o.results.filter(
          (r) => !r.ok && r.status === 409 && r.code === "WORKFLOW_CONFLICT",
        ).length;
        return (winners === 2 && losers === 0) || (winners === 1 && losers === 1);
      }),
    ).toHaveLength(ROUNDS);
    expect(committed).toBeGreaterThanOrEqual(ROUNDS * 2);
  }, 300_000);
});
