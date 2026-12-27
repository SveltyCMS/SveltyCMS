/**
 * @file src/services/automation/automationService.ts
 * @description Core automation engine for SveltyCMS.
 * Manages automation flows (CRUD), executes operation chains,
 * and integrates with the EventBus and existing WebhookService.
 *
 * Features:
 * - Flow CRUD via systemPreferences (DB-agnostic)
 * - Operation executors: webhook, email, log, set_field, condition
 * - Token-aware payload resolution via replaceTokens()
 * - Execution logging with per-operation results
 * - Non-blocking async execution
 * - Event→flow index so mutations do not scan every flow
 */

import { logger } from "@utils/logger";
import { generateUUID as uuidv4 } from "@utils/native-utils";
import { isBenchmarkExternalServicesDisabled } from "@utils/benchmark-runtime";
import { webhookService, type Webhook, type WebhookEvent } from "../webhook-service";
import { eventBus } from "./event-bus";
import type {
  AgenticTaskOperationConfig,
  AutomationEventPayload,
  AutomationFlow,
  AutomationOperation,
  ConditionOperationConfig,
  EmailOperationConfig,
  ExecutionLogEntry,
  ExecutionStatus,
  LogOperationConfig,
  SetFieldOperationConfig,
  WebhookOperationConfig,
} from "./types";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";
import { contentStore } from "@stores/content-registry.svelte";
import type { DatabaseId } from "@src/content/types";

const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

const getDbAdapter = async () => (await loadDbModule()).dbAdapter;

/**
 * Singleton automation service.
 * Registers itself as a listener on the EventBus and manages flow persistence.
 */
export class AutomationService {
  // Per-tenant cache of flows
  private flowsCache: Map<string, { data: AutomationFlow[]; timestamp: number }> = new Map();
  private readonly CACHE_TTL = 60 * 1000; // 1 minute
  /** `${tenantId}` → event → active event-triggered flows. Rebuilt whenever the flows cache refreshes. */
  private eventIndex = new Map<string, Map<string, AutomationFlow[]>>();
  private initialized = false;

  /** Recent execution logs, per tenant (in-memory ring buffer, max `MAX_LOGS`). */
  private executionLogsByTenant = new Map<string, ExecutionLogEntry[]>();
  private readonly MAX_LOGS = 100;
  private readonly LOGS_PREF_KEY = "automations_execution_logs";

  constructor() {}

  /**
   * Initialize the service: register wildcard listener on EventBus.
   * Safe to call multiple times (idempotent).
   */
  public init(): void {
    if (this.initialized) {
      return;
    }
    this.initialized = true;

    eventBus.on("*", this.onAutomationEvent.bind(this));

    logger.info("⚡ AutomationService initialized — listening for events");
  }

  // ── Flow CRUD ──────────────────────────────────────────────

  /** A stored flow is usable only when its operation chain is a real array. */
  private isUsableFlow(flow: unknown): flow is AutomationFlow {
    if (!flow || typeof flow !== "object") return false;
    const candidate = flow as Partial<AutomationFlow>;
    return (
      typeof candidate.id === "string" &&
      typeof candidate.name === "string" &&
      Array.isArray(candidate.operations) &&
      !!candidate.trigger &&
      typeof candidate.trigger === "object"
    );
  }

  /** Get all automation flows for a tenant */
  public async getFlows(tenantId?: string): Promise<AutomationFlow[]> {
    const tid = tenantId || "global";

    const cached = this.flowsCache.get(tid);
    if (cached && Date.now() - cached.timestamp < this.CACHE_TTL) {
      if (!this.eventIndex.has(tid)) this.rebuildEventIndex(tid, cached.data);
      return cached.data;
    }

    try {
      const db = await getDbAdapter();
      if (!db || !db.system) {
        return [];
      }

      const result = await db.system.preferences.get<AutomationFlow[]>("automations_config", {
        scope: "system",
        tenantId: tid as any,
      });
      const flows = result.success && Array.isArray(result.data) ? result.data : [];

      // Enforce tenantId consistency. A malformed row (e.g. `operations` stored
      // as an object by an older API) is skipped instead of crashing the list
      // page on `flow.operations.map(...)`.
      const sanitizedFlows = flows
        .filter((flow) => this.isUsableFlow(flow))
        .map((f) => ({ ...f, tenantId: tid }));

      this.flowsCache.set(tid, {
        data: sanitizedFlows,
        timestamp: Date.now(),
      });
      this.rebuildEventIndex(tid, sanitizedFlows);
      return sanitizedFlows;
    } catch (e) {
      logger.error(`Failed to load automation flows for tenant ${tid}:`, e);
      return [];
    }
  }

  /**
   * Rebuild the per-event flow index for a tenant from the (already cached)
   * flow list. Event dispatch then resolves candidate flows with a single Map
   * lookup instead of scanning every flow on every content mutation.
   */
  private rebuildEventIndex(tid: string, flows: AutomationFlow[]): void {
    const byEvent = new Map<string, AutomationFlow[]>();
    for (const flow of flows) {
      if (!flow.active || flow.trigger?.type !== "event") continue;
      const events = flow.trigger.events ?? [];
      for (let i = 0; i < events.length; i++) {
        const list = byEvent.get(events[i]!);
        if (list) list.push(flow);
        else byEvent.set(events[i]!, [flow]);
      }
    }
    this.eventIndex.set(tid, byEvent);
  }

  /** Get a flow by id, or the full list for `id === "list"`. */
  public async getFlow(id: string, tenantId?: string): Promise<any> {
    const tid = tenantId || "global";
    if (!id || id === "list") {
      return this.getFlows(tid);
    }
    const flows = await this.getFlows(tid);
    return flows.find((f) => f.id === id) ?? null;
  }

  public async saveFlow(flow: Partial<AutomationFlow>, tenantId?: string): Promise<AutomationFlow> {
    const tid = tenantId || "global";

    const db = await getDbAdapter();
    if (!db || !db.system) {
      throw new Error("Database or system not available");
    }

    const current = await this.getFlows(tid);
    const now = nowISODateString();

    const savedFlow: AutomationFlow = {
      id: flow.id || uuidv4(),
      name: flow.name || "Untitled Automation",
      description: flow.description || "",
      active: flow.active ?? true,
      trigger: flow.trigger || { type: "event", events: [] },
      operations: flow.operations || [],
      lastTriggered: flow.lastTriggered,
      triggerCount: flow.triggerCount ?? 0,
      failureCount: flow.failureCount ?? 0,
      createdAt: flow.createdAt || now,
      updatedAt: now,
      tenantId: tid, // Ensure correct tenantId is set
    };

    let updated: AutomationFlow[];
    if (flow.id) {
      updated = current.map((f) => (f.id === flow.id ? savedFlow : f));
    } else {
      updated = [...current, savedFlow];
    }

    await db.system.preferences.set("automations_config", updated, {
      scope: "system",
      tenantId: tid as any,
    });

    // Update cache immediately
    this.flowsCache.set(tid, { data: updated, timestamp: Date.now() });
    this.rebuildEventIndex(tid, updated);

    // Prune cache if it grows too large (e.g. > 500 tenants) to prevent heap pressure
    if (this.flowsCache.size > 500) {
      const oldestKey = this.flowsCache.keys().next().value;
      if (oldestKey) {
        this.flowsCache.delete(oldestKey);
        this.eventIndex.delete(oldestKey);
      }
    }

    return savedFlow;
  }

  /** Delete a flow by ID for a tenant */
  public async deleteFlow(id: string, tenantId?: string): Promise<void> {
    const tid = tenantId || "global";

    const db = await getDbAdapter();
    if (!db || !db.system) {
      return;
    }

    const current = await this.getFlows(tid);
    const initialLength = current.length;
    const updated = current.filter((f) => f.id !== id);

    if (updated.length !== initialLength) {
      await db.system.preferences.set("automations_config", updated, {
        scope: "system",
        tenantId: tid as any,
      });
      this.flowsCache.set(tid, { data: updated, timestamp: Date.now() });
      this.rebuildEventIndex(tid, updated);
    }
  }

  /** Duplicate a flow for a tenant */
  public async duplicateFlow(id: string, tenantId?: string): Promise<AutomationFlow> {
    const tid = tenantId || "global";
    const flow = await this.getFlow(id, tid);
    if (!flow) {
      throw new Error("Flow not found");
    }

    return this.saveFlow(
      {
        ...flow,
        id: undefined,
        name: `${flow.name} (Copy)`,
        active: false,
        triggerCount: 0,
        failureCount: 0,
      },
      tid,
    );
  }

  // ── Event Handling ─────────────────────────────────────────

  /** Wildcard listener for EventBus */
  private async onAutomationEvent(payload: AutomationEventPayload): Promise<void> {
    await this.handleEvent(payload);
  }

  /** Handle an incoming event: find matching flows and execute */
  private async handleEvent(payload: AutomationEventPayload): Promise<void> {
    if (!payload.tenantId) {
      logger.warn(`AutomationService: Event ${payload.event} received without tenantId`);
      return;
    }

    const tid = payload.tenantId;
    // getFlows is cached (60s) and guarantees the event index is built.
    await this.getFlows(tid);

    const candidates = this.eventIndex.get(tid)?.get(payload.event) ?? [];
    if (candidates.length === 0) {
      return;
    }

    const matchingFlows = candidates.filter((flow) => {
      // Collection filter: if specified, entry must match
      if (
        flow.trigger.collections &&
        flow.trigger.collections.length > 0 &&
        payload.collection &&
        !flow.trigger.collections.includes(payload.collection)
      ) {
        return false;
      }

      return true;
    });

    if (matchingFlows.length === 0) {
      return;
    }

    logger.debug(
      `AutomationService: ${payload.event} matched ${matchingFlows.length} flows for tenant ${payload.tenantId}`,
    );

    // Execute matching flows in parallel (non-blocking)
    for (const flow of matchingFlows) {
      this.executeFlow(flow, payload).catch((err) =>
        logger.error(`Automation flow "${flow.name}" execution error:`, err),
      );
    }
  }

  /** Execute a flow's operation chain */
  public async executeFlow(
    flow: AutomationFlow,
    payload: AutomationEventPayload,
  ): Promise<ExecutionLogEntry> {
    const startTime = Date.now();
    const logEntry: ExecutionLogEntry = {
      id: uuidv4(),
      automationId: flow.id,
      automationName: flow.name,
      event: payload.event,
      status: "success",
      operationResults: [],
      duration: 0,
      timestamp: nowISODateString(),
      triggerPayload: this.sanitizePayload(payload),
      tenantId: flow.tenantId,
    };

    for (const operation of flow.operations) {
      const opStart = Date.now();
      try {
        const outcome = await this.executeOperation(operation, payload, flow);

        logEntry.operationResults.push({
          operationId: operation.id,
          type: operation.type,
          status: outcome.result ? "success" : "skipped",
          duration: Date.now() - opStart,
          output: outcome.output,
        });

        // If condition returned false, stop chain
        if (outcome.result === false) {
          logEntry.status = "skipped";
          break;
        }
      } catch (err: any) {
        const errorMsg = err.message;
        logEntry.operationResults.push({
          operationId: operation.id,
          type: operation.type,
          status: "failure",
          duration: Date.now() - opStart,
          error: errorMsg,
        });

        logEntry.status = "failure";
        if (operation.stopOnError !== false) {
          break; // Default: stop chain on error
        }
      }
    }

    logEntry.duration = Date.now() - startTime;

    // Update flow stats (fire-and-forget)
    this.updateFlowStats(flow.id, logEntry.status, flow.tenantId).catch(() => {
      logger.debug("Flow stats update failed silently");
    });

    // Store log entry
    this.addLogEntry(logEntry);

    return logEntry;
  }

  // ── Operation Executors ────────────────────────────────────

  /**
   * Execute a single operation.
   * Returns `{ result, output }` — `result` is false when a condition is not
   * met (skip the rest of the chain), and `output` carries the resolved message
   * for `log` operations so the run history can surface it.
   */
  private async executeOperation(
    operation: AutomationOperation,
    payload: AutomationEventPayload,
    flow: AutomationFlow,
  ): Promise<{ result: boolean; output?: string }> {
    const resolvedConfig = await this.resolveTokensInConfig(
      operation.config as unknown as Record<string, unknown>,
      payload,
    );

    switch (operation.type) {
      case "webhook":
        await this.executeWebhook(
          resolvedConfig as unknown as WebhookOperationConfig,
          payload,
          flow,
        );
        return { result: true };

      case "email":
        await this.executeEmail(resolvedConfig as unknown as EmailOperationConfig, payload);
        return { result: true };

      case "log":
        return {
          result: true,
          output: this.executeLog(resolvedConfig as unknown as LogOperationConfig),
        };

      case "set_field":
        await this.executeSetField(resolvedConfig as unknown as SetFieldOperationConfig, payload);
        return { result: true };

      case "condition":
        return {
          result: this.evaluateCondition(
            resolvedConfig as unknown as ConditionOperationConfig,
            payload,
          ),
        };

      case "agentic_task":
        await this.executeAgenticTask(
          resolvedConfig as unknown as AgenticTaskOperationConfig,
          payload,
        );
        return { result: true };

      default:
        logger.warn(`Unknown operation type: ${operation.type}`);
        return { result: true };
    }
  }

  /**
   * Queue a webhook operation on the durable delivery queue.
   *
   * HMAC signatures, custom body/method and HTTPS-only egress are owned by the
   * `webhook-delivery` job handler; the queue owns retry/backoff and the row is
   * visible in `/config/webhooks/logs`. The operation reports success once
   * enqueued — a failed HTTP attempt is observable there instead of aborting
   * the rest of the chain.
   */
  private async executeWebhook(
    config: WebhookOperationConfig,
    payload: AutomationEventPayload,
    flow: AutomationFlow,
  ): Promise<void> {
    if (!config.url) {
      throw new Error("Webhook operation requires a URL");
    }

    const webhook: Webhook = {
      id: `automation:${flow.id}`,
      name: `Automation: ${flow.name}`,
      url: config.url,
      events: [payload.event as WebhookEvent],
      active: true,
      tenantId: payload.tenantId,
      secret: config.secret,
      headers: config.headers,
    };

    await webhookService.dispatchDelivery(webhook, payload.event, payload, {
      body: config.body || JSON.stringify(payload),
      method: config.method,
      // Automation URLs were already HTTPS-only before the queue migration.
      allowHttp: false,
    });

    logger.debug(`Automation webhook queued to ${config.url} for tenant ${payload.tenantId}`);
  }

  /** Execute an email operation */
  private async executeEmail(
    config: EmailOperationConfig,
    _payload: AutomationEventPayload,
  ): Promise<void> {
    if (isBenchmarkExternalServicesDisabled()) {
      logger.debug(`[Automation] Skipped email to ${config.to} (benchmark mode)`);
      return;
    }

    // Use the core email server utility
    try {
      const { sendMail } = await import("@utils/email.server");
      await sendMail({
        recipientEmail: config.to,
        subject: config.subject,
        templateName: "customEmail", // Using a generic template if needed, or we might need to adjust how custom bodies are handled
        props: {
          body: config.body,
        },
      });
      logger.info(`Automation email sent to ${config.to}: "${config.subject}"`);
    } catch (err) {
      logger.error("Automation email failed:", err);
      throw err;
    }
  }

  /** Execute a log operation and return the resolved message for the run history. */
  private executeLog(config: LogOperationConfig): string {
    const level = config.level || "info";
    const message = config.message || "";
    logger[level](`[Automation] ${message}`);
    return message;
  }

  /** Protected system fields that automations must never mutate via set_field or agentic_task. */
  private static readonly PROTECTED_MUTATION_FIELDS = new Set([
    "_id",
    "id",
    "tenantId",
    "tenant_id",
    "status",
    "isDeleted",
    "deletedAt",
    "createdBy",
    "updatedBy",
    "createdAt",
    "updatedAt",
    "__proto__",
    "constructor",
    "prototype",
  ]);

  /** Sensitive key pattern redacted from persisted automation execution logs. */
  private static readonly SENSITIVE_LOG_KEY_REGEX =
    /^(?:password|passwordhash|passwd|secret|token|apikey|api_key|accesstoken|access_token|refreshtoken|refresh_token|privatekey|private_key|salt|hash|twofactorsecret|backupcodes|sessionid|session_id|cookie|authorization|creditcard|credit_card|ssn)$/i;

  private isProtectedMutationField(field: string | undefined): boolean {
    if (typeof field !== "string" || field.trim().length === 0) return true;
    const trimmed = field.trim();
    return (
      AutomationService.PROTECTED_MUTATION_FIELDS.has(trimmed) || trimmed.startsWith("_scheduled")
    );
  }

  /** Execute a set_field operation */
  private async executeSetField(
    config: SetFieldOperationConfig,
    payload: AutomationEventPayload,
  ): Promise<void> {
    if (this.isProtectedMutationField(config.field)) {
      throw new Error(
        `set_field: Cannot modify protected system field "${String(config.field ?? "")}"`,
      );
    }

    if (!(payload.entryId && payload.collection)) {
      logger.warn("set_field: No entry context available");
      return;
    }

    const db = await getDbAdapter();
    if (!db) {
      throw new Error("Database not available");
    }

    // Update the field on the entry
    await db.crud.update(
      payload.collection,
      payload.entryId as any,
      {
        [config.field]: config.value,
      },
      { tenantId: payload.tenantId as any },
    );

    logger.debug(
      `Automation set_field: ${config.field} = ${config.value} on ${payload.entryId} (tenant: ${payload.tenantId})`,
    );
  }

  /** Evaluate a condition operation */
  private evaluateCondition(
    config: ConditionOperationConfig,
    payload: AutomationEventPayload,
  ): boolean {
    const fieldValue = payload.data?.[config.field];

    switch (config.operator) {
      case "equals":
        return String(fieldValue) === config.value;
      case "not_equals":
        return String(fieldValue) !== config.value;
      case "contains":
        return String(fieldValue ?? "").includes(config.value ?? "");
      case "not_contains":
        return !String(fieldValue ?? "").includes(config.value ?? "");
      case "exists":
        return fieldValue !== undefined && fieldValue !== null && fieldValue !== "";
      case "not_exists":
        return fieldValue === undefined || fieldValue === null || fieldValue === "";
      default:
        return true;
    }
  }

  /** Execute an agentic task operation via local AIService (privacy-first) */
  private async executeAgenticTask(
    config: AgenticTaskOperationConfig,
    payload: AutomationEventPayload,
  ): Promise<void> {
    const { aiService } = await import("@src/services/core/ai-service");

    const sourceText =
      config.prompt ||
      (payload.data
        ? Object.values(payload.data)
            .filter((v) => typeof v === "string")
            .join("\n")
        : "");

    if (!sourceText) {
      logger.warn("Agentic task: No source text available to process");
      return;
    }

    let result: string;

    switch (config.taskType) {
      case "summarize":
        result = await aiService.process("Summarize this content concisely.", sourceText);
        break;

      case "translate":
        result = await aiService.translate(sourceText, "auto", config.targetLanguage || "en");
        break;

      case "enrich":
        result = await aiService.enrichText(sourceText, "rewrite");
        break;

      case "classify":
        result = await aiService.process(
          "Classify this content into one of these categories: news, tutorial, reference, opinion, announcement. Return only the category name.",
          sourceText,
        );
        break;

      case "generate_tags":
        result = await aiService.process(
          "Generate 5 descriptive, comma-separated tags for this content. Return only the tags.",
          sourceText,
        );
        break;

      default:
        logger.warn(`Agentic task: Unknown task type: ${config.taskType}`);
        return;
    }

    logger.info(`Agentic task (${config.taskType}) completed for tenant ${payload.tenantId}`);

    // Optionally write result back to the entry
    if (config.targetField && payload.entryId && payload.collection) {
      if (this.isProtectedMutationField(config.targetField)) {
        throw new Error(
          `agentic_task: Cannot write to protected system field "${String(config.targetField)}"`,
        );
      }
      const db = await getDbAdapter();
      if (db) {
        await db.crud.update(
          payload.collection,
          payload.entryId as any,
          { [config.targetField]: result },
          { tenantId: payload.tenantId as any },
        );
        logger.debug(`Agentic task: Wrote result to ${config.targetField} on ${payload.entryId}`);
      }
    }
  }

  // ── Token Resolution ───────────────────────────────────────

  /** Resolve {{ tokens }} in operation config values */
  private async resolveTokensInConfig(
    config: Record<string, unknown>,
    payload: AutomationEventPayload,
  ): Promise<Record<string, unknown>> {
    try {
      const { replaceTokens } = await import("@src/services/token/engine");

      const context = {
        entry: payload.data || {},
        user: {
          ...payload.user,
          _id: payload.user?._id || "",
          email: payload.user?.email || "system@automation",
          role: "guest",
          permissions: [],
        } as any,
        system: { now: payload.timestamp as any },
        // Automation-specific context
        trigger: {
          event: payload.event,
          collection: payload.collection,
          entryId: payload.entryId,
          timestamp: payload.timestamp,
          previous: payload.previousData || {},
          tenantId: payload.tenantId,
        },
      } as any;

      const resolved: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(config)) {
        if (typeof value === "string" && value.includes("{{")) {
          resolved[key] = await replaceTokens(value, context);
        } else {
          resolved[key] = value;
        }
      }

      return resolved;
    } catch {
      // Token resolution unavailable, using raw config
      logger.debug("Token resolution unavailable, using raw config");
      return config;
    }
  }

  // ── Stats & Logging ────────────────────────────────────────

  private async updateFlowStats(
    flowId: string,
    status: ExecutionStatus,
    tenantId: string,
  ): Promise<void> {
    const cached = this.flowsCache.get(tenantId);
    if (!cached) {
      return;
    }

    const flow = cached.data.find((f) => f.id === flowId);
    if (flow) {
      flow.lastTriggered = nowISODateString();
      flow.triggerCount = (flow.triggerCount || 0) + 1;
      if (status === "failure") {
        flow.failureCount = (flow.failureCount || 0) + 1;
      }

      // Persist stats update
      const db = await getDbAdapter();
      if (db && db.system) {
        await db.system.preferences
          .set("automations_config", cached.data, {
            scope: "system",
            tenantId: tenantId as any,
          })
          .catch(() => {
            logger.debug("Automation config persistence failed silently");
          });
      }
    }
  }

  private addLogEntry(entry: ExecutionLogEntry): void {
    const tid = entry.tenantId || "global";
    const buffer = this.executionLogsByTenant.get(tid) ?? [];
    buffer.unshift(entry);
    if (buffer.length > this.MAX_LOGS) {
      buffer.length = this.MAX_LOGS;
    }
    this.executionLogsByTenant.set(tid, buffer);

    // Persist the bounded, tenant-scoped run history so it survives restarts.
    void this.persistLogs(tid, buffer);
  }

  private async persistLogs(tid: string, logs: ExecutionLogEntry[]): Promise<void> {
    try {
      const db = await getDbAdapter();
      if (!db?.system) return;
      await db.system.preferences.set(this.LOGS_PREF_KEY, logs, {
        scope: "system",
        tenantId: tid as DatabaseId,
      });
    } catch (err) {
      logger.debug("Automation execution log persistence failed", err);
    }
  }

  private async loadLogs(tid: string): Promise<ExecutionLogEntry[]> {
    try {
      const db = await getDbAdapter();
      if (!db?.system) return [];
      const result = await db.system.preferences.get<ExecutionLogEntry[]>(this.LOGS_PREF_KEY, {
        scope: "system",
        tenantId: tid as DatabaseId,
      });
      return result.success && Array.isArray(result.data) ? result.data : [];
    } catch (err) {
      logger.debug("Automation execution log load failed", err);
      return [];
    }
  }

  /**
   * Sanitizes the payload to prevent memory leaks from large document snapshots
   * and to redact sensitive / `omit: true` fields before persisting logs.
   * Truncates strings over 5KB and limits nested object depth.
   */
  private sanitizePayload(payload: unknown, depth = 0, omittedKeys?: ReadonlySet<string>): any {
    if (depth > 3 || payload === null || typeof payload !== "object") {
      return payload;
    }

    let resolvedOmitted = omittedKeys;
    if (depth === 0 && !resolvedOmitted && !Array.isArray(payload)) {
      const rec = payload as Record<string, unknown>;
      const colName = typeof rec.collection === "string" ? rec.collection : undefined;
      const tid = typeof rec.tenantId === "string" ? rec.tenantId : null;
      if (colName) {
        try {
          // Best-effort lookup of schema `omit: true` / guarded fields.
          const schema = contentStore.getCollection(colName, tid);
          if (schema?.fields && Array.isArray(schema.fields)) {
            const set = new Set<string>();
            for (const rawField of schema.fields) {
              const f = rawField as unknown as Record<string, unknown>;
              const perm = f.permissions as { omit?: unknown } | undefined;
              const isOmitted = f.omit === true || perm?.omit === true;
              if (isOmitted) {
                const name = String(f.db_fieldName ?? f.name ?? "");
                if (name) set.add(name);
              }
            }
            if (set.size > 0) resolvedOmitted = set;
          }
        } catch {
          // catch-allow: best-effort schema lookup for log redaction
        }
      }
    }

    if (Array.isArray(payload)) {
      return payload
        .slice(0, 10)
        .map((item) => this.sanitizePayload(item, depth + 1, resolvedOmitted));
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      if (AutomationService.SENSITIVE_LOG_KEY_REGEX.test(key) || resolvedOmitted?.has(key)) {
        sanitized[key] = "[REDACTED]";
      } else if (typeof value === "string") {
        // Truncate large strings (e.g. base64 images or massive text fields)
        sanitized[key] = value.length > 5120 ? value.substring(0, 5120) + "... [Truncated]" : value;
      } else if (value !== null && typeof value === "object") {
        sanitized[key] = this.sanitizePayload(value, depth + 1, resolvedOmitted);
      } else {
        sanitized[key] = value;
      }
    }
    return sanitized;
  }

  /** Get recent execution logs (optionally filtered by automation ID and tenant) */
  public async getLogs(automationId?: string, tenantId?: string): Promise<ExecutionLogEntry[]> {
    const tid = tenantId || "global";
    let logs = this.executionLogsByTenant.get(tid);
    if (!logs) {
      logs = await this.loadLogs(tid);
      this.executionLogsByTenant.set(tid, logs);
    }
    if (automationId) {
      logs = logs.filter((l) => l.automationId === automationId);
    }
    return logs;
  }

  /** Clear flow cache (force reload on next access) */
  public invalidateCache(tenantId?: string): void {
    if (tenantId) {
      this.flowsCache.delete(tenantId);
      this.eventIndex.delete(tenantId);
    } else {
      this.flowsCache.clear();
      this.eventIndex.clear();
    }
  }
}

const AUTOMATION_SERVICE_KEY = "__AUTOMATION_SERVICE_INSTANCE__";

export const automationService: AutomationService =
  (globalThis as any)[AUTOMATION_SERVICE_KEY] ||
  ((globalThis as any)[AUTOMATION_SERVICE_KEY] = new AutomationService());
