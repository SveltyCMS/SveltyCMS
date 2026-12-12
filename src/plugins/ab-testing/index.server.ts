/**
 * @file src/plugins/ab-testing/index.server.ts
 * @description Server-side wiring for the A/B Testing plugin: public
 * assignment/goal routes, an admin results route, the in-memory placement
 * registry and cache invalidation on experiment changes.
 *
 * Features:
 * - `POST /api/plugins/ab-testing/assign` — consent-gated, sticky assignment + signed ticket
 * - `POST /api/plugins/ab-testing/goal` — server-confirmed conversion (ticket-verified)
 * - `GET /api/plugins/ab-testing/results` — always-valid report + SRM (admin)
 * - `POST /api/plugins/ab-testing/guardrail` — evaluate per-variant metrics and auto-pause (admin)
 * - Placement registry with zero-cost idle lookups
 * - `afterSave` / `afterDelete` invalidation
 */

import { json } from "@sveltejs/kit";
import type { RequestEvent } from "@sveltejs/kit";
import type { BaseEntity, DatabaseId } from "@src/content/types";
import type { QueryFilter } from "@src/databases/db-interface";
import { getDb } from "@src/databases/db";
import { pluginRegistry } from "@src/plugins/registry";
import { logger } from "@utils/logger";
import type { PluginContext, PluginLifecycleHooks, PluginPart, PluginServerModule } from "../types";
import {
  assignVariant,
  pseudonym,
  signTicket,
  verifyTicket,
  type AbAudience,
  type AbExperiment,
  type AbVariant,
  type AssignmentContext,
  type ExperimentState,
} from "./assignment";
import { AB_CONSENT_COOKIE, hasAbConsent, type ConsentCookieReader } from "./consent";
import {
  AB_EXPERIMENTS_COLLECTION,
  findAssignment,
  recordAssignment,
  recordGoal,
  tallyExperiment,
} from "./ledger";
import { PlacementRegistry, type PlacementEntry } from "./placement-registry";
import { guardrailDecision, summarizeSequential } from "./stats";
import { normalizeAbSettings, type AbSettings } from "./settings";
import { guardrailMetrics } from "./metrics";
import { migrations } from "./migrations/001-ab-tables";

export { migrations };

const PLUGIN_ID = "ab-testing";
const VISITOR_COOKIE = "ab-visitor";
const MAX_VISITOR_ID_LENGTH = 128;

interface ExperimentRow extends BaseEntity {
  name?: string;
  status?: string;
  placements?: unknown;
  variants?: unknown;
  goal?: string;
  windowDays?: number;
  audience?: unknown;
  winner?: string | null;
}

const abRegistry = new PlacementRegistry();
const loadedTenants = new Set<string>();
const settingsCache = new Map<string, AbSettings>();
const secretCache = new Map<string, string>();

// --- Parsing helpers --------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function asRecordArray(value: unknown): Record<string, unknown>[] {
  const parsed = asJson(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is Record<string, unknown> => asRecord(entry) !== null);
}

function normalizeState(value: unknown): ExperimentState {
  return value === "active" || value === "paused" || value === "finished" ? value : "draft";
}

function parseVariants(value: unknown): AbVariant[] {
  const variants: AbVariant[] = [];
  for (const record of asRecordArray(value)) {
    const id = typeof record.id === "string" ? record.id : null;
    const weight =
      typeof record.weight === "number" && Number.isFinite(record.weight) ? record.weight : null;
    if (!id || weight === null) continue;
    variants.push({
      id,
      label: typeof record.label === "string" ? record.label : id,
      weight,
      content: record.content,
    });
  }
  return variants;
}

function parsePlacements(value: unknown): string[] {
  const parsed = asJson(value);
  if (Array.isArray(parsed)) {
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  }
  if (typeof parsed === "string") {
    return parsed
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  return [];
}

function parseAudience(value: unknown): AbAudience | null {
  const record = asRecord(asJson(value));
  if (!record) return null;
  const pick = (key: string): string | null =>
    typeof record[key] === "string" ? (record[key] as string) : null;
  const participation =
    typeof record.participation === "number" && Number.isFinite(record.participation)
      ? record.participation
      : null;
  return {
    device: pick("device"),
    locale: pick("locale"),
    campaign: pick("campaign"),
    participation,
  };
}

function toExperiment(row: ExperimentRow): AbExperiment | null {
  const variants = parseVariants(row.variants);
  if (variants.length === 0 || typeof row.goal !== "string" || row.goal.length === 0) return null;
  const windowDays =
    typeof row.windowDays === "number" && Number.isFinite(row.windowDays)
      ? Math.min(90, Math.max(1, Math.round(row.windowDays)))
      : 7;
  return {
    id: String(row._id),
    tenantId: row.tenantId ? String(row.tenantId) : null,
    state: normalizeState(row.status),
    variants,
    goal: row.goal,
    windowDays,
    audience: parseAudience(row.audience),
    winner: typeof row.winner === "string" ? row.winner : null,
  };
}

function toEntries(row: ExperimentRow): PlacementEntry[] {
  const experiment = toExperiment(row);
  if (!experiment || experiment.state === "draft") return [];
  return parsePlacements(row.placements).map((placement) => ({ placement, experiment }));
}

function parseContext(value: unknown): AssignmentContext {
  const record = asRecord(value);
  if (!record) return {};
  const pick = (key: string): string | undefined =>
    typeof record[key] === "string" ? (record[key] as string) : undefined;
  return { device: pick("device"), locale: pick("locale"), campaign: pick("campaign") };
}

function readTenant(event: RequestEvent): string {
  const locals = event.locals as { tenantId?: string | null };
  return String(locals.tenantId ?? "default");
}

function readVisitorId(event: RequestEvent, bodyValue: unknown): string | null {
  const raw =
    typeof bodyValue === "string" && bodyValue.trim().length > 0
      ? bodyValue.trim()
      : event.cookies.get(VISITOR_COOKIE);
  return raw ? raw.slice(0, MAX_VISITOR_ID_LENGTH) : null;
}

async function readJsonBody(event: RequestEvent): Promise<Record<string, unknown> | null> {
  try {
    const body = await event.request.json();
    return asRecord(body);
  } catch {
    return null;
  }
}

// --- Registry + secret ------------------------------------------------------

/** In-memory placement registry (exported for host-side SSR integration). */
export const abPlacementRegistry = abRegistry;

function invalidate(tenantId: string): void {
  abRegistry.invalidate(tenantId);
  loadedTenants.delete(tenantId);
  settingsCache.delete(tenantId);
  secretCache.delete(tenantId);
}

/** Lazily load a tenant's experiments into the registry (once per process). */
export async function ensureAbPlacementsLoaded(tenantId: string): Promise<void> {
  if (loadedTenants.has(tenantId)) return;
  loadedTenants.add(tenantId);
  const db = await getDb();
  if (!db) {
    loadedTenants.delete(tenantId);
    return;
  }
  try {
    const filter: QueryFilter<ExperimentRow> = { tenantId: tenantId as DatabaseId };
    const result = await db.crud.findMany<ExperimentRow>(AB_EXPERIMENTS_COLLECTION, filter, {
      tenantId: tenantId as DatabaseId,
      limit: 1000,
    });
    const entries: PlacementEntry[] = [];
    if (!result.success) {
      // Transient read failure: do NOT lock the tenant into an empty registry.
      // Leave any previously loaded state in place and retry on the next request.
      loadedTenants.delete(tenantId);
      return;
    }
    for (const row of result.data ?? []) entries.push(...toEntries(row));
    abRegistry.load(tenantId, entries);
  } catch (err) {
    logger.debug("[ab-testing] placement registry load failed", { err });
    loadedTenants.delete(tenantId);
  }
}

/** Resolve the HMAC signing secret: env first, then decrypted plugin settings. */
async function resolveSecret(tenantId: string): Promise<string | null> {
  const cached = secretCache.get(tenantId);
  if (cached) return cached;

  const envSecret = process.env.PLUGIN_AB_TESTING_SECRET || process.env.AB_TESTING_SECRET;
  if (envSecret && envSecret.length >= 16) {
    secretCache.set(tenantId, envSecret);
    return envSecret;
  }
  try {
    const settings = await pluginRegistry.getDecryptedSettings(PLUGIN_ID, tenantId);
    const secret = settings?.signingSecret;
    if (typeof secret === "string" && secret.length >= 16) {
      secretCache.set(tenantId, secret);
      return secret;
    }
  } catch {
    // catch-allow: the settings service may not be initialised during early boot
  }
  return null;
}

/** Resolve (and cache) the non-secret settings that drive consent and statistics. */
async function resolveSettings(tenantId: string): Promise<AbSettings> {
  const cached = settingsCache.get(tenantId);
  if (cached) return cached;
  let raw: unknown = null;
  try {
    raw = await pluginRegistry.getDecryptedSettings(PLUGIN_ID, tenantId);
  } catch {
    // catch-allow: the settings service may not be initialised during early boot
  }
  const resolved = normalizeAbSettings(raw);
  settingsCache.set(tenantId, resolved);
  return resolved;
}

// --- Automatic guardrails ---------------------------------------------------

const sweepState = new Map<string, { since: number; lastAt: number }>();
const EVAL_MIN_SAMPLES_BETWEEN_SWEEPS = 50;
const EVAL_MIN_ARM_REQUESTS = 20;
const EVAL_MIN_INTERVAL_MS = 60_000;

function shouldSweep(tenantId: string): boolean {
  const state = sweepState.get(tenantId) ?? { since: 0, lastAt: 0 };
  state.since += 1;
  sweepState.set(tenantId, state);
  if (state.since < EVAL_MIN_SAMPLES_BETWEEN_SWEEPS) return false;
  const now = Date.now();
  if (now - state.lastAt < EVAL_MIN_INTERVAL_MS) return false;
  state.since = 0;
  state.lastAt = now;
  return true;
}

/**
 * Evaluate active experiments from the in-memory assignment metrics and pause
 * any whose non-control arm breaches the error-rate or p95 guardrail. Runs from
 * the assign path (traffic-driven), so an idle site never pays for it and no
 * external caller is required.
 */
async function evaluateGuardrails(
  tenantId: string,
): Promise<{ experimentId: string; reasons: string[] }[]> {
  const paused: { experimentId: string; reasons: string[] }[] = [];
  const experiments = abRegistry.experiments(tenantId);
  if (experiments.length === 0) return paused;
  const db = await getDb();
  if (!db) return paused;
  const settings = await resolveSettings(tenantId);

  for (const experiment of experiments) {
    if (experiment.state !== "active" || experiment.variants.length < 2) continue;
    const control = experiment.variants[0];
    const controlMetrics = guardrailMetrics.snapshot(experiment.id, control.id);
    if (controlMetrics.requests < EVAL_MIN_ARM_REQUESTS) continue;

    for (const variant of experiment.variants.slice(1)) {
      const variantMetrics = guardrailMetrics.snapshot(experiment.id, variant.id);
      if (variantMetrics.requests < EVAL_MIN_ARM_REQUESTS) continue;
      const decision = guardrailDecision({
        control: controlMetrics,
        variant: variantMetrics,
        latencyTolerance: settings.latencyTolerance,
        errorDelta: settings.errorDelta,
        alpha: settings.defaultAlpha,
      });
      if (!decision.pause) continue;

      await db.crud.update<ExperimentRow>(
        AB_EXPERIMENTS_COLLECTION,
        experiment.id as DatabaseId,
        { status: "paused" },
        { tenantId: tenantId as DatabaseId },
      );
      guardrailMetrics.clearExperiment(experiment.id);
      paused.push({ experimentId: experiment.id, reasons: decision.reasons });
      break;
    }
  }

  if (paused.length > 0) invalidate(tenantId);
  return paused;
}

function triggerGuardrailSweep(tenantId: string): void {
  if (!shouldSweep(tenantId)) return;
  void evaluateGuardrails(tenantId).catch((err: unknown) => {
    logger.debug("[ab-testing] guardrail sweep failed", { err });
  });
}

/** Typed result of resolving a render variant for a placement. */
export interface RenderVariantResult {
  experimentId: string;
  variantId: string;
  variant: AbVariant;
  goal: string;
}

/**
 * Server-side variant resolution for host renderers (site starter, headless
 * SSR). Call after `ensureAbPlacementsLoaded(tenantId)`; returns null when no
 * active placement/experiment applies (the idle fast path).
 */
export function resolveActiveVariant(
  tenantId: string,
  placement: string,
  visitorId: string,
  context: AssignmentContext = {},
): RenderVariantResult | null {
  for (const experiment of abRegistry.get(tenantId, placement)) {
    const variant = assignVariant(experiment, visitorId, context);
    if (variant) {
      return { experimentId: experiment.id, variantId: variant.id, variant, goal: experiment.goal };
    }
  }
  return null;
}

/**
 * Canonical enablement check: a persisted per-tenant plugin state wins over the
 * plugin's static `metadata.enabled` default (the same pattern the commerce and
 * unified-data-hub plugins use). Cached through the plugin settings service.
 */
async function isAbTestingEnabled(tenantId: string): Promise<boolean> {
  const plugin = pluginRegistry.get(PLUGIN_ID);
  if (!plugin) return false;
  try {
    const state = await pluginRegistry.getPluginState(PLUGIN_ID, tenantId);
    if (state) return state.enabled === true;
  } catch (err) {
    // catch-allow: the settings service may not be initialised during early boot;
    // fall back to the static default rather than failing the render.
    logger.debug("[ab-testing] plugin state lookup failed; using static default", { err });
  }
  return plugin.metadata.enabled === true;
}

/**
 * Full resolution for the public render path: enablement → consent → cached
 * placement load → sticky assignment. Returns null on every inert path so a
 * page without an experiment renders exactly as before.
 */
export async function resolveRenderVariant(input: {
  tenantId: string;
  placement: string;
  visitorId: string;
  cookies?: ConsentCookieReader | null;
  context?: AssignmentContext;
}): Promise<RenderVariantResult | null> {
  const { tenantId, placement, visitorId, cookies, context } = input;
  if (!tenantId || !placement || !visitorId) return null;
  if (!(await isAbTestingEnabled(tenantId))) return null;

  const settings = await resolveSettings(tenantId);
  if (!hasAbConsent(cookies, settings.consentCookieName)) return null;

  await ensureAbPlacementsLoaded(tenantId);
  // Idle fast path: this is an in-memory lookup. `ensureAbPlacementsLoaded` is
  // cached per tenant, so a tenant/placement with no active experiment costs no
  // database query after the first load.
  if (abRegistry.get(tenantId, placement).length === 0) return null;
  return resolveActiveVariant(tenantId, placement, visitorId, context);
}

// --- Routes -----------------------------------------------------------------

async function handleAssign(event: RequestEvent): Promise<Response> {
  const body = await readJsonBody(event);
  const placement = typeof body?.placement === "string" ? body.placement.trim() : "";
  if (!placement) return json({ success: false, message: "placement required" }, { status: 400 });

  const tenantId = readTenant(event);
  const settings = await resolveSettings(tenantId);
  if (!hasAbConsent(event.cookies, settings.consentCookieName)) {
    return json({ success: true, consented: false, variant: null });
  }

  await ensureAbPlacementsLoaded(tenantId);
  const experiments = abRegistry.get(tenantId, placement);
  if (experiments.length === 0) return json({ success: true, consented: true, variant: null });

  const visitorRaw = readVisitorId(event, body?.visitorId);
  if (!visitorRaw) {
    return json({ success: true, consented: true, variant: null, message: "visitorId required" });
  }

  const context = parseContext(body?.context);
  let chosen: { experiment: AbExperiment; variant: AbVariant } | null = null;
  for (const experiment of experiments) {
    const variant = assignVariant(experiment, visitorRaw, context);
    if (variant) {
      chosen = { experiment, variant };
      break;
    }
  }
  if (!chosen) return json({ success: true, consented: true, variant: null });

  // Paused/finished experiments still resolve the variant so the page keeps
  // rendering consistently, but they must not accrue exposure or conversions —
  // counting them would deflate the control rate and bias the statistics.
  if (chosen.experiment.state !== "active") {
    return json({
      success: true,
      consented: true,
      tracked: false,
      experimentId: chosen.experiment.id,
      variantId: chosen.variant.id,
      goal: chosen.experiment.goal,
      variant: chosen.variant,
      assignmentId: null,
      ticket: null,
      expires: null,
    });
  }

  const secret = await resolveSecret(tenantId);
  const startedAt = performance.now();
  if (!secret) {
    guardrailMetrics.record(
      chosen.experiment.id,
      chosen.variant.id,
      performance.now() - startedAt,
      true,
    );
    triggerGuardrailSweep(tenantId);
    return json({ success: false, message: "A/B signing secret not configured" }, { status: 503 });
  }

  const visitorHash = pseudonym(secret, visitorRaw);
  let assignmentId: string | undefined;
  let ledgerFailed = false;
  const db = await getDb();
  if (db) {
    try {
      const row = await recordAssignment(db, {
        tenantId,
        experimentId: chosen.experiment.id,
        variantId: chosen.variant.id,
        visitorId: visitorHash,
        placement,
        context: { ...context },
      });
      if (row) assignmentId = String(row._id);
    } catch (err) {
      ledgerFailed = true;
      // catch-allow: the ledger is best-effort; a write failure must not break the page
      logger.debug("[ab-testing] assignment ledger write failed", { err });
    }
  }

  const expires = Date.now() + chosen.experiment.windowDays * 86_400_000;
  const ticket = signTicket(
    {
      experimentId: chosen.experiment.id,
      variantId: chosen.variant.id,
      visitor: visitorHash,
      goal: chosen.experiment.goal,
      tenantId,
      assignmentId,
      expires,
    },
    secret,
  );

  guardrailMetrics.record(
    chosen.experiment.id,
    chosen.variant.id,
    performance.now() - startedAt,
    ledgerFailed,
  );
  triggerGuardrailSweep(tenantId);

  return json({
    success: true,
    consented: true,
    experimentId: chosen.experiment.id,
    variantId: chosen.variant.id,
    goal: chosen.experiment.goal,
    variant: chosen.variant,
    assignmentId: assignmentId ?? null,
    ticket,
    expires,
  });
}

async function handleGoal(event: RequestEvent): Promise<Response> {
  const body = await readJsonBody(event);
  const token = typeof body?.ticket === "string" ? body.ticket : "";
  const visitorRaw = readVisitorId(event, body?.visitorId);
  if (!token || !visitorRaw) {
    return json({ success: false, message: "ticket and visitorId required" }, { status: 400 });
  }

  const tenantId = readTenant(event);
  const settings = await resolveSettings(tenantId);
  if (!hasAbConsent(event.cookies, settings.consentCookieName)) {
    return json({ success: false, consented: false, message: "consent required" }, { status: 403 });
  }

  const secret = await resolveSecret(tenantId);
  if (!secret) {
    return json({ success: false, message: "A/B signing secret not configured" }, { status: 503 });
  }
  const ticket = verifyTicket(token, visitorRaw, secret);
  if (!ticket) {
    return json({ success: false, message: "invalid or expired ticket" }, { status: 403 });
  }

  const db = await getDb();
  if (!db) return json({ success: false, message: "database not ready" }, { status: 503 });

  let assignmentId = ticket.assignmentId;
  if (!assignmentId) {
    const existing = await findAssignment(db, tenantId, ticket.experimentId, ticket.visitor);
    assignmentId = existing ? String(existing._id) : undefined;
  }
  if (!assignmentId) {
    return json({ success: false, message: "assignment not found" }, { status: 404 });
  }

  const value =
    typeof body?.value === "number" && Number.isFinite(body.value) ? body.value : undefined;
  // The goal comes from the SIGNED ticket, never the client body.
  const recorded = await recordGoal(db, {
    tenantId,
    assignmentId,
    goal: ticket.goal,
    value,
  });
  return json({ success: recorded }, { status: recorded ? 200 : 500 });
}

async function handleResults(event: RequestEvent): Promise<Response> {
  const experimentId = event.url.searchParams.get("experimentId");
  if (!experimentId) {
    return json({ success: false, message: "experimentId required" }, { status: 400 });
  }
  const db = await getDb();
  if (!db) return json({ success: false, message: "database not ready" }, { status: 503 });

  const tenantId = readTenant(event);
  const result = await db.crud.findById<ExperimentRow>(
    AB_EXPERIMENTS_COLLECTION,
    experimentId as DatabaseId,
    { tenantId: tenantId as DatabaseId },
  );
  if (!result.success || !result.data) {
    return json({ success: false, message: "experiment not found" }, { status: 404 });
  }
  const experiment = toExperiment(result.data);
  if (!experiment) {
    return json({ success: false, message: "experiment has no valid variants" }, { status: 422 });
  }

  const samples = await tallyExperiment(
    db,
    tenantId,
    experiment.id,
    experiment.variants.map((variant) => ({ id: variant.id, weight: variant.weight })),
  );
  const settings = await resolveSettings(tenantId);
  const report = summarizeSequential(samples, settings.defaultAlpha);
  return json({
    success: true,
    experiment: { id: experiment.id, state: experiment.state, goal: experiment.goal },
    samples,
    report,
  });
}

interface GuardrailArm {
  errors: number;
  requests: number;
  p95Ms: number;
}

function parseGuardrailArm(value: unknown): GuardrailArm | null {
  const record = asRecord(value);
  if (!record) return null;
  const { errors, requests, p95Ms } = record;
  if (typeof errors !== "number" || !Number.isFinite(errors) || errors < 0) return null;
  if (typeof requests !== "number" || !Number.isFinite(requests) || requests < 0) return null;
  if (typeof p95Ms !== "number" || !Number.isFinite(p95Ms) || p95Ms < 0) return null;
  return { errors: Math.floor(errors), requests: Math.floor(requests), p95Ms };
}

/**
 * `POST /api/plugins/ab-testing/guardrail` — evaluate per-variant operational
 * metrics and auto-pause the experiment on a breach. The host (or a metrics
 * bridge) posts the measured control/variant error counts and p95; the plugin
 * applies the tenant's configured tolerance and pauses instead of crowning a
 * slow or error-prone variant.
 */
async function handleGuardrail(event: RequestEvent): Promise<Response> {
  const body = await readJsonBody(event);
  const experimentId = typeof body?.experimentId === "string" ? body.experimentId.trim() : "";
  if (!experimentId) {
    return json({ success: false, message: "experimentId required" }, { status: 400 });
  }
  const control = parseGuardrailArm(body?.control);
  const variant = parseGuardrailArm(body?.variant);
  if (!control || !variant) {
    return json(
      { success: false, message: "control and variant metrics are required" },
      { status: 400 },
    );
  }

  const db = await getDb();
  if (!db) return json({ success: false, message: "database not ready" }, { status: 503 });

  const tenantId = readTenant(event);
  const found = await db.crud.findById<ExperimentRow>(
    AB_EXPERIMENTS_COLLECTION,
    experimentId as DatabaseId,
    { tenantId: tenantId as DatabaseId },
  );
  if (!found.success || !found.data) {
    return json({ success: false, message: "experiment not found" }, { status: 404 });
  }

  const settings = await resolveSettings(tenantId);
  const decision = guardrailDecision({
    control,
    variant,
    latencyTolerance: settings.latencyTolerance,
    errorDelta: settings.errorDelta,
    alpha: settings.defaultAlpha,
  });

  if (decision.pause) {
    await db.crud.update<ExperimentRow>(
      AB_EXPERIMENTS_COLLECTION,
      experimentId as DatabaseId,
      { status: "paused" },
      { tenantId: tenantId as DatabaseId },
    );
    invalidate(tenantId);
  }

  return json({
    success: true,
    paused: decision.pause,
    reasons: decision.reasons,
    experiment: {
      id: experimentId,
      state: decision.pause ? "paused" : normalizeState(found.data.status),
    },
  });
}

// --- Parts + hooks ----------------------------------------------------------

export const parts: PluginPart[] = [
  { type: "capability", capabilities: ["db:read", "db:write", "settings:read"] },
  {
    type: "settings",
    declaration: {
      label: "A/B Testing",
      description:
        "Signing secret for assignment tickets and the default statistical/guardrail thresholds.",
      fields: [
        {
          type: "secret",
          name: "signingSecret",
          label: "HMAC signing secret",
          description:
            "Signs assignment and goal tickets. Also readable from PLUGIN_AB_TESTING_SECRET.",
        },
        {
          type: "string",
          name: "consentCookieName",
          label: "Consent cookie",
          default: AB_CONSENT_COOKIE,
          description: "Cookie whose grant is required before an exposure is recorded.",
        },
        {
          type: "number",
          name: "defaultAlpha",
          label: "Significance (alpha)",
          default: 0.05,
          min: 0.001,
          max: 0.2,
          step: 0.001,
        },
        {
          type: "number",
          name: "latencyTolerance",
          label: "p95 latency tolerance",
          default: 1.2,
          min: 1,
          max: 3,
          step: 0.05,
        },
        {
          type: "number",
          name: "errorDelta",
          label: "Error-rate guardrail (absolute)",
          default: 0.02,
          min: 0,
          max: 0.2,
          step: 0.005,
        },
      ],
    },
  },
  {
    type: "schema",
    collections: [
      {
        name: "plugin_ab-testing_experiments",
        label: "A/B Experiments",
        slug: "ab-experiments",
        icon: "mdi:ab-testing",
        description: "Experiment definitions, variants, audience and lifecycle state.",
        fields: [
          { name: "name", label: "Name", widget: { Name: "Input" }, required: true },
          { name: "status", label: "Status", widget: { Name: "Select" } },
          { name: "placements", label: "Placements", widget: { Name: "JsonEditor" } },
          { name: "variants", label: "Variants", widget: { Name: "JsonEditor" } },
          { name: "goal", label: "Goal", widget: { Name: "Input" }, required: true },
          { name: "windowDays", label: "Window (days)", widget: { Name: "Number" } },
          { name: "audience", label: "Audience", widget: { Name: "JsonEditor" } },
          { name: "winner", label: "Winner", widget: { Name: "Input" } },
        ],
      },
      {
        name: "plugin_ab-testing_assignments",
        label: "A/B Assignments",
        slug: "ab-assignments",
        icon: "mdi:account-multiple-check",
        description: "Pseudonymous first-exposure assignments (the sticky ledger).",
        fields: [
          { name: "experimentId", label: "Experiment", widget: { Name: "Input" } },
          { name: "variantId", label: "Variant", widget: { Name: "Input" } },
          { name: "visitorId", label: "Visitor (pseudonym)", widget: { Name: "Input" } },
          { name: "placement", label: "Placement", widget: { Name: "Input" } },
          { name: "context", label: "Context", widget: { Name: "JsonEditor" } },
        ],
      },
      {
        name: "plugin_ab-testing_events",
        label: "A/B Events",
        slug: "ab-events",
        icon: "mdi:chart-line",
        description: "Server-confirmed conversion events, deduplicated per assignment and goal.",
        fields: [
          { name: "experimentId", label: "Experiment", widget: { Name: "Input" } },
          { name: "variantId", label: "Variant", widget: { Name: "Input" } },
          { name: "visitorId", label: "Visitor (pseudonym)", widget: { Name: "Input" } },
          { name: "assignmentId", label: "Assignment", widget: { Name: "Input" } },
          { name: "goal", label: "Goal", widget: { Name: "Input" } },
          { name: "value", label: "Value", widget: { Name: "Number" } },
        ],
      },
    ],
  },
  {
    type: "route",
    routes: [
      {
        path: "/api/plugins/ab-testing/assign",
        method: "POST",
        requiredCapabilities: "public",
        handler: handleAssign,
      },
      {
        path: "/api/plugins/ab-testing/goal",
        method: "POST",
        requiredCapabilities: "public",
        handler: handleGoal,
      },
      {
        path: "/api/plugins/ab-testing/results",
        method: "GET",
        requiredCapabilities: ["system:settings"],
        handler: handleResults,
      },
      {
        path: "/api/plugins/ab-testing/guardrail",
        method: "POST",
        requiredCapabilities: ["system:settings"],
        handler: handleGuardrail,
      },
    ],
  },
];

export const hooks: PluginLifecycleHooks = {
  afterSave: async (context: PluginContext, collection: string) => {
    if (collection === AB_EXPERIMENTS_COLLECTION) invalidate(context.tenantId);
  },
  afterDelete: async (context: PluginContext, collection: string) => {
    if (collection === AB_EXPERIMENTS_COLLECTION) invalidate(context.tenantId);
  },
};

const serverModule: PluginServerModule = {
  parts,
  hooks,
  migrations,
};

export default serverModule;
