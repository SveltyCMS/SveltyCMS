/**
 * @file src/plugins/ab-testing/assignment.ts
 * @description Deterministic, sticky variant assignment and tamper-proof
 * assignment tickets for the A/B Testing plugin.
 *
 * Assignment is a SHA-256 bucket over `[experimentId, visitorId]` — the same
 * visitor always lands in the same variant for a given experiment, across
 * pages and requests, with no stored read on the hot path. Tickets are
 * HMAC-SHA-256 signed so a client cannot forge a `variantId` or a
 * server-confirmed goal.
 *
 * Features:
 * - Stable SHA-256 bucketing (no PII leaves the host; visitor ids are pseudonymous)
 * - State-aware resolution (draft → none, paused → control, finished → winner)
 * - Audience eligibility (device/locale/campaign/participation)
 * - HMAC-signed assignment tickets with timing-safe verification
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export type ExperimentState = "draft" | "active" | "paused" | "finished";

export interface AbVariant {
  id: string;
  label: string;
  /** Traffic weight in percent; the active variants must sum to 100. */
  weight: number;
  /** Opaque host payload rendered for this variant (block/page/HTML). */
  content?: unknown;
}

export interface AbAudience {
  device?: string | null;
  locale?: string | null;
  campaign?: string | null;
  /** Fraction of eligible traffic entered into the test, 0–100. */
  participation?: number | null;
}

export interface AbExperiment {
  id: string;
  tenantId?: string | null;
  state: ExperimentState;
  variants: readonly AbVariant[];
  goal: string;
  /** Attribution window in days (1–90). */
  windowDays: number;
  audience?: AbAudience | null;
  winner?: string | null;
}

export interface AssignmentContext {
  device?: string | null;
  locale?: string | null;
  campaign?: string | null;
}

/** Uniform [0, 1) bucket over an arbitrary tuple of string/number parts. */
export function bucketOf(...parts: readonly (string | number)[]): number {
  const digest = createHash("sha256").update(JSON.stringify(parts)).digest();
  return digest.readUInt32BE(0) / 2 ** 32;
}

/** Audience dimensions checked for eligibility (hoisted to avoid per-call allocation). */
const AUDIENCE_KEYS = ["device", "locale", "campaign"] as const;

/** True when the visitor is inside the experiment's audience. */
export function isEligible(
  experiment: AbExperiment,
  visitorId: string,
  context: AssignmentContext = {},
): boolean {
  const audience = experiment.audience;
  if (!audience) return true;
  for (const key of AUDIENCE_KEYS) {
    const rule = audience[key];
    if (rule && rule !== "any" && rule !== context[key]) return false;
  }
  const participation = audience.participation ?? 100;
  if (participation >= 100) return true;
  if (participation <= 0) return false;
  return bucketOf("participation", experiment.id, visitorId) * 100 < participation;
}

/**
 * Resolve the variant for a visitor. `preview` pins a variant (editor preview,
 * excluded from measurement by the caller). Returns undefined when the
 * experiment is not serving traffic or the visitor is ineligible.
 */
export function assignVariant(
  experiment: AbExperiment | null | undefined,
  visitorId: string,
  context: AssignmentContext = {},
  preview?: string,
): AbVariant | undefined {
  if (!experiment) return undefined;
  if (preview) return experiment.variants.find((v) => v.id === preview);
  if (experiment.state === "finished") {
    const winner = experiment.winner;
    return experiment.variants.find((v) => v.id === winner) ?? experiment.variants[0];
  }
  if (experiment.state === "paused") return experiment.variants[0];
  if (experiment.state !== "active") return undefined;
  if (!isEligible(experiment, visitorId, context)) return undefined;

  const total = experiment.variants.reduce((sum, v) => sum + Math.max(0, v.weight), 0);
  if (total <= 0) return undefined;

  const target = bucketOf(experiment.id, visitorId) * total;
  let edge = 0;
  for (const variant of experiment.variants) {
    edge += Math.max(0, variant.weight);
    if (edge > target) return variant;
  }
  return experiment.variants[experiment.variants.length - 1];
}

/** Stable, non-reversible visitor pseudonym (never store the raw visitor id). */
export function pseudonym(secret: string, visitorId: string): string {
  return createHmac("sha256", secret).update(visitorId).digest("base64url");
}

export interface AssignmentTicket {
  experimentId: string;
  variantId: string;
  /** Pseudonym of the visitor (HMAC), not the raw id. */
  visitor: string;
  goal: string;
  tenantId?: string | null;
  /** Ledger assignment row id, when the server recorded one. */
  assignmentId?: string;
  /** Unix epoch milliseconds. */
  expires: number;
}

const MAX_TICKET_LENGTH = 4096;
const MAX_TICKET_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** Sign a ticket: `<base64url(json)>.<base64url(hmac)>`. */
export function signTicket(ticket: AssignmentTicket, secret: string): string {
  const body = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  const signature = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${signature}`;
}

/** Verify a signed ticket for a visitor; returns null on any mismatch. */
export function verifyTicket(
  token: string,
  visitorId: string,
  secret: string,
  now = Date.now(),
): AssignmentTicket | null {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TICKET_LENGTH) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, signature] = parts;
  const expected = Buffer.from(createHmac("sha256", secret).update(body).digest("base64url"));
  const supplied = Buffer.from(signature);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;

  let ticket: AssignmentTicket;
  try {
    ticket = JSON.parse(Buffer.from(body, "base64url").toString()) as AssignmentTicket;
  } catch {
    return null;
  }
  if (
    !ticket ||
    typeof ticket.experimentId !== "string" ||
    typeof ticket.variantId !== "string" ||
    typeof ticket.goal !== "string" ||
    typeof ticket.visitor !== "string" ||
    (ticket.assignmentId !== undefined && typeof ticket.assignmentId !== "string") ||
    !Number.isSafeInteger(ticket.expires) ||
    ticket.expires <= now ||
    ticket.expires > now + MAX_TICKET_TTL_MS
  ) {
    return null;
  }
  return ticket.visitor === pseudonym(secret, visitorId) ? ticket : null;
}
