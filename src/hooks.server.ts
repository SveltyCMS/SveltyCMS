/**
 * @file src/hooks.server.ts
 * @description Hook middleware pipeline with unified metrics and automated security response
 *
 * This file orchestrates a streamlined sequence of middleware to handle
 * all incoming server requests. The architecture emphasizes security, observability,
 * and performance with unified metrics collection and automated threat detection.
 *
 * Updated 2026-03-15:
 * - Moved addSecurityHeaders to TOP of sequence → ensures headers on ALL responses,
 *   including errors thrown by earlier middlewares (rate-limit 429, firewall blocks, etc.)
 */

// 🟢 Bun/Node compatibility: Shim `node:v8` for the `bson` package
// Boot profiler first: its `performance.now()` origin must be the earliest
// possible point of module evaluation for the phase deltas to mean anything.
import { markBoot } from "@utils/boot-profile";
import "@utils/v8-shim";

/** Cached lazy handle to the settings service — one module-registry lookup instead of one per call. */
let settingsServiceModulePromise:
  | Promise<typeof import("@src/services/core/settings-service")>
  | undefined;
function loadSettingsServiceModule(): Promise<
  typeof import("@src/services/core/settings-service")
> {
  return (settingsServiceModulePromise ??= import("@src/services/core/settings-service"));
}

/** Cached lazy handle to the DB module — one module-registry lookup instead of one per call. */
let dbModulePromise: Promise<typeof import("@src/databases/db")> | undefined;
function loadDbModule(): Promise<typeof import("@src/databases/db")> {
  return (dbModulePromise ??= import("@src/databases/db"));
}

/** Cached lazy handle to the content engine — one module-registry lookup instead of one per call. */
let contentModulePromise: Promise<typeof import("@src/content/index.server")> | undefined;
function loadContentModule(): Promise<typeof import("@src/content/index.server")> {
  return (contentModulePromise ??= import("@src/content/index.server"));
}

import { metricsService } from "@src/services/observability/metrics-service";
import { sequence, type Handle, type HandleServerError } from "@sveltejs/kit/hooks";
import { isRedirect } from "@sveltejs/kit";
import { logger } from "@utils/logger";
// 🔐 ENTERPRISE: chained audit file sink (logs/app.log) — activates once per boot.
import "@utils/logger.server";
import { building } from "$app/env";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { getHeapStatistics } from "node:v8";
import { runWithContext, runWithTrace, getTrace, traceSpan } from "@utils/context";

// 🚀 SK3: background services are STATICALLY imported (they start on READY).
// Dynamic import() of these modules left Rolldown's cyclic-chunk initializers
// un-run in the production build (named exports stayed undefined forever —
// automationService.init() crashed the boot). Static imports participate in
// the kit runtime's chunk graph, which initializes them correctly.
import { jobQueue } from "@src/services/background/jobs/job-queue-service";
import { automationService } from "@src/services/background/automation/automation-service";
import { watchdog } from "@src/services/system/watchdog";
import { telemetryService } from "@src/services/observability/telemetry-service";
import { startScheduler } from "@src/services/scheduler";
import { startBehavioralEngine } from "@src/services/intelligence/behavioral-learner";
import {
  startWalCheckpointScheduler,
  DEFAULT_MAX_WAL_BYTES,
  type WalCheckpointResult,
} from "@src/services/background/wal-checkpoint.server";
import { startIndexUsageReporter } from "@src/services/background/index-usage.server";
import { outboxService } from "@src/services/outbox/outbox-service";
import { scheduleBackgroundBoot } from "@src/services/boot/deferred-boot";
// ESM shims for CJS packages that still read __filename / __dirname at runtime
if (typeof (globalThis as any).__filename === "undefined") {
  (globalThis as any).__filename = fileURLToPath(import.meta.url);
}
if (typeof (globalThis as any).__dirname === "undefined") {
  (globalThis as any).__dirname = dirname((globalThis as any).__filename);
}

import { isSetupComplete } from "./utils/setup-check-fast";
import { classifyRequest, RequestLane } from "./hooks/handle-request-classifier";
import {
  isCollectionWriteLanePath,
  tryCollectionWriteLane,
  isGraphqlWriteLanePath,
  tryGraphqlWriteLane,
} from "./hooks/handle-collection-write-lane";
import { isSimpleCollectionRead, tryCollectionReadLane } from "./hooks/handle-collection-read-lane";
import { isSystemReady } from "@src/stores/system/state.svelte.ts";
import { resetIdCounters } from "@utils/id-generator";
import { handleApiError } from "@utils/error-handling";
import { handleTurboPipeline } from "./hooks/handle-turbo-pipeline.server";
import { handleTurboGet } from "./hooks/handle-turbo-get";
import { handleCompression } from "./hooks/handle-compression";
import { applyAllSecurityHeaders } from "./hooks/handle-security-headers";
import { registerWsAuthenticator } from "@src/services/collaboration/ws-auth-registry";
import { routeResourceStateMachine } from "@src/services/core/route-resource-state-machine";
import {
  initHardwareProfile,
  getHardwareProfile,
  describeHardware,
  hardwareDiagnostics,
  isHeapAligned,
} from "@utils/hardware-profile";
import { generateUUID } from "@utils/native-utils";
import { startCpuProfilerIfEnabled } from "@utils/cpu-profiler";
import { installFastLanes } from "./hooks/fast-lane.server";
import { Policy, hasPolicy } from "./hooks/policy";
import { resolveRoutePolicy } from "./hooks/route-table";
import { assertProductionPreflight } from "@src/server/preflight";
import { EventLoopShedder, type RequestPriority } from "@utils/event-loop-shedder";

const eventLoopShedder = new EventLoopShedder();
if (!building) {
  eventLoopShedder.start();
}

function classifyLoadShedPriority(
  pathname: string,
  method: string,
  hasAuth: boolean,
): RequestPriority {
  if (method !== "GET" && method !== "HEAD") return "high";
  if (
    pathname.startsWith("/api/auth") ||
    pathname.startsWith("/login") ||
    pathname.startsWith("/api/setup") ||
    pathname.startsWith("/setup")
  ) {
    return "high";
  }
  if (
    !hasAuth &&
    (pathname.startsWith("/api/search") ||
      pathname.startsWith("/api/analytics") ||
      pathname.startsWith("/api/telemetry"))
  ) {
    return "low";
  }
  return "normal";
}

if (!building) {
  assertProductionPreflight(process.env, {
    setupComplete: isSetupComplete(),
    allowConfigFileSecrets: true,
  });
}

// 🧠 ONE HARDWARE DETECTION AT PROCESS START: detects the host once and publishes
// the shared profile to the global registry — every module, chunk and worker
// import (DB pools, sharp, module loader, compression, dashboard) reads the same
// object and tunes itself for THIS machine.
initHardwareProfile();
logger.info(`[Boot] Hardware profile: ${describeHardware()}`);

// 🩺 HEAP ALIGNMENT SELF-CHECK: on any hardware, tell the operator when the
// runtime's own heap ceiling is not aligned with the memory the OS allows —
// V8 on Node 24 reads cgroups but is not conservative on tiny boxes (measured:
// 259 MB of heap in a 256 MB container). Starting via `index.cjs` applies the
// profile's cap (or set NODE_OPTIONS=--max-old-space-size=… when the entry is
// owned by an external supervisor). Emitted at ERROR on purpose: production
// defaults to `LOG_LEVEL=error`, and a misconfiguration that leads to OOM kills
// must not be filtered out of the operator's logs. Never fatal.
{
  const hw = getHardwareProfile();
  const heapLimitBytes = getHeapStatistics().heap_size_limit;
  if (!isHeapAligned(heapLimitBytes, hw.effectiveMemoryBytes)) {
    const heapMb = Math.round(heapLimitBytes / (1024 * 1024));
    const limitMb = Math.round(hw.effectiveMemoryBytes / (1024 * 1024));
    logger.error(
      `[Boot] V8 heap limit ${heapMb}MB is not aligned with the ${limitMb}MB memory limit (>75%) — ` +
        `cpu=${hw.tier} mem=${hw.memTier} cores=${hw.cores}/${hw.hostCores} · ` +
        `start via \`index.cjs\` for the derived ${hw.nodeHeapMb}MB cap, or set ` +
        `NODE_OPTIONS=--max-old-space-size=${hw.nodeHeapMb} (SVELTY_NO_HEAP_CAP=1 silences this).`,
    );
  }
}

// 🔬 OPT-IN V8 SAMPLING: `SVELTY_CPU_PROFILE=<dir>` writes a `.cpuprofile`
// snapshot every interval, which is what makes cold-path attribution possible
// under a harness that SIGTERMs then SIGKILLs the child — `node --cpu-prof`
// only writes on a clean exit, so that run leaves no file at all. Off by
// default: one env read when unset.
if (!building) void startCpuProfilerIfEnabled();

// 🧪 FAST LANES: publish the lane registry for the server entry (`build/index.js`).
// The collection READ lane is **on by default** (`SVELTY_FAST_LANE=0` opts out); the
// collection WRITE lane is opt-in (`SVELTY_FAST_LANE_WRITE=1`) because it carries
// mutation bodies. See `hooks/fast-lane.server.ts` for the bypass policy
// (`LANE_BYPASSED_HOOKS`) and the guards that keep both lanes honest.
installFastLanes();

// 🔐 /ws COLLABORATION AUTH: the standalone yjs-sync-server bundle cannot import
// app internals, so it consults this registry (globalThis bridge) at upgrade
// time. Reuses hooks.ws `upgrade()` — the same session pipeline as HTTP
// (LRU→store→Redis→DB, negative cache, test-mode bypass). Fail-closed: a
// missing/failing authenticator rejects the upgrade.
registerWsAuthenticator(async (request) => {
  try {
    const { upgrade } = await import("./hooks.ws");
    const result = await upgrade({
      url: request.url,
      headers: request.headers,
      req: { headers: request.headers },
    });
    if (!result) return null;
    return { userId: String(result.profile._id), tenantId: result.tenantId };
  } catch (err) {
    logger.warn("[WsAuth] Authenticator failed — rejecting upgrade:", err);
    return null;
  }
});

// 🚀 ZERO-RESTART ARCHITECTURE:
// We track the setup state dynamically to allow the system to switch from
// 'SETUP' mode to 'READY' mode without a full process restart.
let setupComplete =
  (typeof (globalThis as any).__SVELTY_SETUP_COMPLETE__ !== "undefined" &&
    (globalThis as any).__SVELTY_SETUP_COMPLETE__ === true) ||
  isSetupComplete();

// 🚀 SETUP-STATE MEMO: isSetupComplete() performs a sync fs probe
// (existsSync + readFileSync) with only a ~2s internal TTL — bursty admin
// traffic pays one disk hit per burst. Memoize for 60s; setup paths always
// bypass the memo so wizard/API transitions are observed immediately.
let setupCheckMemo: { value: boolean; at: number } | null = null;
const SETUP_CHECK_MEMO_TTL_MS = 60_000;

function currentSetupStateWithMemo(pathname: string): boolean {
  // Setup paths AND the testing API bypass the memo: the wizard writes the
  // config and the testing reset/seed flips the DB-backed setup state, so the
  // memoized value would otherwise be stale for up to 60s after those flows
  // (observed: E2E golden journeys ran the setup pipeline — no authorization,
  // no locals.roles — right after a reset while the memo still cached false).
  if (
    pathname.startsWith("/setup") ||
    pathname.startsWith("/api/setup") ||
    pathname.startsWith("/api/testing")
  ) {
    const v = isSetupComplete();
    setupCheckMemo = { value: v, at: Date.now() };
    return v;
  }
  const now = Date.now();
  if (setupCheckMemo && now - setupCheckMemo.at < SETUP_CHECK_MEMO_TTL_MS) {
    return setupCheckMemo.value;
  }
  const v = isSetupComplete();
  setupCheckMemo = { value: v, at: now };
  return v;
}

// ✨ ENTERPRISE: Stable Node ID for Distributed Cache Sync (Phase 8)
if (typeof (globalThis as any).__SVELTY_NODE_ID__ === "undefined") {
  (globalThis as any).__SVELTY_NODE_ID__ = generateUUID();
}

// Only import full CMS hooks if setup is complete to avoid premature DB load
const passThrough: Handle = ({ event, resolve }) => resolve(event);

let handleSecurity: Handle = passThrough,
  handleRateLimit: Handle = passThrough,
  handleUserPreferences: Handle = passThrough,
  handleAuthentication: Handle = passThrough,
  handleAuthorization: Handle = passThrough,
  handleLocalContext: Handle = passThrough,
  handleApiRequests: Handle = passThrough,
  handleAuditLogging: Handle = passThrough,
  handleTokenResolution: Handle = passThrough,
  handleRedirects: Handle = passThrough,
  handleSystemState: Handle = passThrough,
  handleTestIsolation: Handle = passThrough;

// ✨ ENTERPRISE: Lazy-loaded handle variables for dynamic mode switching
let fullMiddlewareInitialized = false;

async function ensureFullMiddleware() {
  if (fullMiddlewareInitialized) return;

  // 🚀 PARALLEL LOADING: imports are independent — sequential awaits serialized
  // hot-swap latency when setup completes (~80% faster than 15 chained awaits).
  const [
    security,
    rateLimit,
    preferences,
    auth,
    authz,
    context,
    api,
    audit,
    token,
    redirects,
    state,
    isolation,
  ] = await Promise.all([
    import("./hooks/handle-security"),
    import("./hooks/handle-rate-limit"),
    import("./hooks/handle-user-preferences"),
    import("./hooks/handle-authentication"),
    import("./hooks/handle-authorization"),
    import("./hooks/handle-local-context"),
    import("./hooks/handle-api-requests"),
    import("./hooks/handle-audit-logging"),
    import("./hooks/handle-token-resolution"),
    import("./hooks/handle-redirects"),
    import("./hooks/handle-system-state"),
    import("./hooks/handle-test-isolation"),
  ]);

  handleSecurity = security.handleSecurity;
  handleRateLimit = rateLimit.handleRateLimit;
  handleUserPreferences = preferences.handleUserPreferences;
  handleAuthentication = auth.handleAuthentication;
  handleAuthorization = authz.handleAuthorization;
  handleLocalContext = context.handleLocalContext;
  handleApiRequests = api.handleApiRequests;
  handleAuditLogging = audit.handleAuditLogging;
  handleTokenResolution = token.handleTokenResolution;
  handleRedirects = redirects.handleRedirects;
  handleSystemState = state.handleSystemState;
  handleTestIsolation = isolation.handleTestIsolation;

  if (typeof auth.prewarmAuthenticationHotPaths === "function") {
    auth.prewarmAuthenticationHotPaths();
  }

  fullMiddlewareInitialized = true;
  markBoot("middleware-ready");
  // 🛡️ Invalidate any pipeline cached before the real handlers were loaded:
  // a first request racing the async module load would otherwise be served
  // by passThrough handlers forever (security/authz permanently bypassed).
  cachedPipelineReady = null;
  cachedPipelineApi = null;
  cachedPipelineApiWrite = null;
  cachedPipelineSetup = null;
}

// Skip the eager warm-up during build analysis: SvelteKit runs the app while
// building, but no request is served then, and prewarm would emit runtime-only
// warnings (e.g. missing JWT secret). Requests still lazy-load the middleware
// through getPipeline/handle(), which covers prerendering too.
if (setupComplete && !building) {
  ensureFullMiddleware().catch((err) => logger.error("Failed to lazy-load full middleware:", err));
}

const IS_QUIET = typeof process !== "undefined" && process.env.QUIET === "true";
const HEALTH_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
  Expires: "0",
};
const HEALTH_HEADERS_WITH_LANE = {
  ...HEALTH_HEADERS,
  "x-svelty-lane": "HEALTH",
} as const;

let cachedHealthUptimeAt = -1;
let cachedHealthUptimeStr = "0";
let cachedHealthDbType = "";
let cachedHealthDbTypeJson = '"unknown"';
let cachedHealthState = "";
let cachedHealthStateJson = '"SETUP"';

// --- Server Startup Logic ---
if (!building) {
  // ✨ NEW: Smart initialization logic that respects the system state machine
  // This ensures setup-wizard stays lean and non-critical services only start when needed.
  import("@src/stores/system/state.svelte.ts").then(({ overallState }) => {
    let isServicesInitialized = false;

    const unsubscribe = overallState.subscribe(async (state) => {
      const readyStates = ["READY", "WARMING", "WARMED", "DEGRADED"];
      if (readyStates.includes(state) && !isServicesInitialized) {
        isServicesInitialized = true;
        // ✨ Hardware-Adaptive Tuning — the profile was detected ONCE at process
        // start (module scope above) and published to the shared global registry.
        // Here we only APPLY the knobs that must be set on the ready state.
        //
        // `UV_THREADPOOL_SIZE` is deliberately NOT set here: libuv reads it
        // before the loop starts, so a runtime assignment is a no-op (measured:
        // blocking pbkdf2 n=8/n=4 wall-time ratio 1.69 when set at runtime vs
        // 1.25 when set in the environment). The entry (`index.cjs`) applies the
        // profile's derived value before the server starts; `hw.threadPoolSize`
        // is the reported/derived value and honours an operator-set env.
        //
        // sharp is NOT warmed here either: the loader applies these same libvips
        // knobs on first use. Loading libvips at boot kept its native heap
        // resident on API-only deployments that never touch media.
        const hw = getHardwareProfile();

        logger.info(`[System] ${describeHardware(hw)}`);

        // ✨ Parallel Service Initialization (Optimized for Cold Start)
        // Pre-build the cached middleware pipelines so the first request skips
        // sequence() assembly. Do not invoke them here: SvelteKit's sequence()
        // reads the request AsyncLocalStorage, and a synthetic event has no
        // store ("Could not get the request store"). The handlers compile on
        // the first real request.
        try {
          await Promise.all([
            getPipeline(RequestLane.API_READ),
            getPipeline(RequestLane.API_WRITE),
            getPipeline(RequestLane.APP_SSR),
          ]);
          logger.debug("[System] Middleware pipelines pre-built");
        } catch (err) {
          logger.warn("[System] Pipeline pre-build failed (non-fatal):", err);
        }

        // 🚀 DEFERRED PRE-WARM (cold start): defer heavy dynamic-import graphs
        // (`graphql`, Yoga JIT schema, write-path lazy modules) past the boot
        // promise so the HTTP server answers health probes and reads without
        // parsing ~10+ MB of cold modules synchronously during startup.
        scheduleBackgroundBoot(async () => {
          import("graphql")
            .catch((err) => logger.error("[System] GraphQL pre-warm failed", err))
            .then(() => import("@src/services/core/settings-service"))
            .catch((err) => logger.error("[System] Settings service pre-warm failed", err));

          import("@src/routes/api/graphql/+server")
            .then(async ({ _getYogaApp }) => {
              const { getDb } = await loadDbModule();
              const adapter = getDb();
              if (adapter && typeof adapter.isConnected === "function" && adapter.isConnected()) {
                await _getYogaApp(adapter, "global");
                logger.debug("[GraphQL] Schema pre-warmed at boot");
              }
            })
            .catch((err) => logger.error("[System] GraphQL schema pre-warm failed", err));

          try {
            const lazy = await import("@src/services/sdk/namespaces/collections/lazy-services");
            await Promise.allSettled([
              lazy.getWorkflowServiceLazy(),
              lazy.getResponseCacheLazy(),
              lazy.getPubSubLazy(),
              lazy.getOutboxLazy(),
              lazy.getTokenEngineLazy(),
              lazy.getHistoryServiceLazy(),
              lazy.getDbModuleLazy(),
              import("@src/services/security/field-permission-service"),
              import("@src/content/index.server"),
              import("@utils/modify-request"),
              import("@src/databases/tenant-adapter"),
              import("@src/databases/auth/session-manager").then((m) => m.getDefaultSessionStore()),
            ]);
            logger.debug("[System] Lazy write-path modules pre-warmed");
          } catch (err) {
            logger.debug("[System] Deferred write-path pre-warm skipped:", err);
          }
        }, "Prewarm");

        // 🚀 BACKGROUND SERVICES:
        // Decoupled from the API process when SVELTY_BACKGROUND_MODE is "child"
        // (supervised separate process). In-process fallback activates for dev / tests.
        const bgMode = (process.env.SVELTY_BACKGROUND_MODE || "").toLowerCase().trim();
        const isChildWorker = process.env.SVELTY_IS_BACKGROUND_WORKER === "true";
        const isExternal = bgMode === "child" && !isChildWorker;
        const isDisabled = bgMode === "disabled" || bgMode === "off" || bgMode === "0";

        if (isDisabled) {
          logger.info("[Background] Pollers disabled via SVELTY_BACKGROUND_MODE");
        } else if (isExternal) {
          logger.info(
            "[Background] Pollers delegated to external child worker (SVELTY_BACKGROUND_MODE=child)",
          );
        } else {
          // 🚀 DEFERRED BACKGROUND BOOT (cold start): none of these services is
          // needed to answer a health probe or the first page request, so they
          // start one macrotask AFTER the boot promise resolves instead of inside
          // it. Calls, order and per-service error handling are unchanged.
          scheduleBackgroundBoot(async () => {
            jobQueue.startPolling();
            automationService.init();
            watchdog.start();
            startScheduler();
            startBehavioralEngine();
            // Transactional outbox — deliver pending events (webhooks fan-out)
            outboxService.startPolling(5_000);

            // 🧹 WAL housekeeping — see startWalHousekeeping(). Pure periodic
            // housekeeping (a 5s PASSIVE-checkpoint interval whose first tick is
            // at +5s), so it defers with the rest: no write depends on it having
            // started, only the WAL-size cap (64 MB) and idle checkpoints do.
            await startWalHousekeeping().catch((err) =>
              logger.error("[WAL] Housekeeping scheduler failed to start", err),
            );

            // 📊 Index usage — one-shot PostgreSQL catalog read; see
            // startIndexUsageReport(). Fire-and-forget by design: nothing on
            // the request path depends on it, and it never throws into boot.
            await startIndexUsageReport().catch((err) =>
              logger.debug("[IndexUsage] reporter failed to start", err),
            );

            // Telemetry check — ONCE per boot.
            //
            // There is deliberately NO periodic timer. A heartbeat is sent when the
            // process boots and when an operator explicitly asks for a check
            // (`GET /api/telemetry/stats`). `TelemetryService.CHECK_INTERVAL` (12 h)
            // is an in-memory CACHE that suppresses duplicate heartbeats from
            // repeated on-demand checks — it is not a scheduler. A timer here would
            // turn the documented "boot or update" contract into "every 12 hours",
            // which a self-hosted CMS must not do silently
            // (docs/reference/architecture/telemetry-ecology.mdx).
            const initialTelemetryCheck = setTimeout(() => {
              telemetryService
                .checkUpdateStatus()
                .catch((err) => logger.error("Initial telemetry check failed", err));
            }, 10_000);
            // Housekeeping timers must never keep the event loop alive (clean Ctrl+C exit).
            void initialTelemetryCheck.unref?.();
          }, "Background");
        }

        // Cleanup: Unsubscribe once services are initialized
        // Defer unsubscribe to next tick to avoid ReferenceError if subscribe is synchronous
        Promise.resolve().then(() => {
          if (typeof unsubscribe === "function") {
            unsubscribe();
          }
        });
      }
    });
  });

  if (!IS_QUIET) {
    logger.info("✅ DB module loaded. System will initialize background services when READY.");
  }
}

// ✨ ENTERPRISE: Graceful Shutdown Registry
let inFlightRequests = 0;

/**
 * Schedule SQLite WAL checkpoints. Runs by default (opt out with
 * `SVELTY_WAL_CHECKPOINT=0`), paired with the default `wal_autocheckpoint=0`.
 *
 * The measured 2026-09-27 A/B (achievements §3.35) put every >10 ms write statement in
 * the auto-checkpoint's synchronous fsync path. With the auto-checkpoint disabled, this
 * runs the checkpoint when `inFlightRequests` is 0 — the cost lands in a quiet moment
 * instead of on a waiting request — forces one after 60 s without an idle window, and
 * checkpoints early once the WAL exceeds the size cap (`SVELTY_WAL_MAX_BYTES`, default
 * 64 MB) so a never-idle server cannot grow the WAL without bound.
 *
 * Adapter-agnostic: only SQLite exposes `runWalCheckpoint`, so other engines no-op.
 */
async function startWalHousekeeping(): Promise<void> {
  if (process.env.SVELTY_WAL_CHECKPOINT === "0") return;
  // Dynamic import keeps the DB layer out of the hook's boot graph (the same
  // pattern as the GraphQL pre-warm above); the module is already loaded at READY.
  const { getDb } = await loadDbModule();
  // Structural narrowing: only the SQLite adapter exposes `runWalCheckpoint`.
  const adapter = getDb() as unknown as
    | {
        runWalCheckpoint?: (mode: "PASSIVE") => WalCheckpointResult;
        getWalSizeBytes?: () => number;
      }
    | null
    | undefined;
  if (typeof adapter?.runWalCheckpoint !== "function") return;
  const checkpoint = adapter.runWalCheckpoint.bind(adapter);
  const walSizeBytes =
    typeof adapter.getWalSizeBytes === "function"
      ? adapter.getWalSizeBytes.bind(adapter)
      : undefined;

  const rawMax = process.env.SVELTY_WAL_MAX_BYTES?.trim();
  const maxWalBytes = rawMax && /^\d+$/.test(rawMax) ? Number(rawMax) : DEFAULT_MAX_WAL_BYTES;

  const globalWithWal = globalThis as { __SVELTY_WAL_CHECKPOINT_STOP__?: () => void };
  // HMR re-evaluates this module — never stack schedulers.
  globalWithWal.__SVELTY_WAL_CHECKPOINT_STOP__?.();

  globalWithWal.__SVELTY_WAL_CHECKPOINT_STOP__ = startWalCheckpointScheduler({
    checkpoint,
    isIdle: () => inFlightRequests === 0,
    walSizeBytes,
    maxWalBytes,
  });
}

/**
 * Emit one unused-index report for PostgreSQL.
 *
 * The lazy index schedulers only create trees; `pg_stat_user_indexes` is the
 * only source that says whether anything reads them. This is a single catalog
 * read (`SVELTY_INDEX_USAGE_REPORT=0` opts out), fire-and-forget so no request
 * waits for it. Pruning is a separate, explicit opt-in inside the reporter.
 */
async function startIndexUsageReport(): Promise<void> {
  if (process.env.SVELTY_INDEX_USAGE_REPORT === "0") return;
  const { getDb } = await loadDbModule();
  startIndexUsageReporter(getDb());
}
/** Cheap per-request id sequence for the non-trace path (see handle()). */
let requestSeq = 0;

type ShutdownGlobal = typeof globalThis & {
  __SVELTY_SHUTTING_DOWN__?: boolean;
  __SVELTY_SIGNAL_HANDLERS_INSTALLED__?: boolean;
};

function isViteRunnerClosedError(reason: unknown): boolean {
  const msg =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string"
        ? reason
        : reason && typeof reason === "object" && "message" in reason
          ? String((reason as { message: unknown }).message)
          : String(reason ?? "");
  return /module runner has been closed|vite.*closed|server is closed/i.test(msg);
}

if (!building) {
  const g = globalThis as ShutdownGlobal;

  // HMR re-evaluates hooks.server.ts — only install process listeners once per process
  if (!g.__SVELTY_SIGNAL_HANDLERS_INSTALLED__) {
    g.__SVELTY_SIGNAL_HANDLERS_INSTALLED__ = true;

    let shutdownStartedAt = 0;

    const handleSignal = async (signal: string) => {
      // Re-entrancy: double Ctrl+C / stacked HMR listeners must not re-enter.
      // A genuine SECOND signal is the user asking to force-quit — honour it
      // instead of silently swallowing it (that made Ctrl+C look like a no-op
      // whenever the first graceful pass stalled). Same-tick duplicates from
      // stacked listeners are ignored via the time guard.
      if (g.__SVELTY_SHUTTING_DOWN__) {
        if (Date.now() - shutdownStartedAt > 500) {
          logger.warn(`Received ${signal} again — forcing immediate exit.`);
          process.exit(1);
        }
        return;
      }
      shutdownStartedAt = Date.now();
      g.__SVELTY_SHUTTING_DOWN__ = true;

      logger.info(`Received ${signal}. Starting graceful shutdown...`);
      eventLoopShedder.stop();
      const shutdownTimeout = setTimeout(() => {
        logger.error(`Graceful shutdown timed out after 10s. Force exiting.`);
        process.exit(1);
      }, 10000);

      try {
        // Drain period (bounded — don't hang forever if counters desync)
        const drainDeadline = Date.now() + 5_000;
        let lastLoggedCount = -1;
        while (inFlightRequests > 0 && Date.now() < drainDeadline) {
          // Log only when the counter changes — not every 250ms tick (log flood
          // under active traffic during shutdown).
          if (inFlightRequests !== lastLoggedCount) {
            logger.info(`Waiting for ${inFlightRequests} in-flight requests to drain...`);
            lastLoggedCount = inFlightRequests;
          }
          await new Promise((r) => setTimeout(r, 250));
        }

        // 🚀 GRACEFUL WS SHUTDOWN: send `1001 Going Away` to every tracked
        // connection so realtime clients can reconnect cleanly instead of
        // hanging until the adapter force-kicks them.
        try {
          const { closeAllConnections } = await import("./hooks.ws");
          const closed = closeAllConnections(1001, "Server shutting down");
          if (closed > 0) logger.info(`Gracefully closed ${closed} WebSocket connection(s)`);
        } catch (err) {
          logger.debug("WS close skipped (hooks.ws not loaded):", err);
        }

        // In Vite dev, process exit often closes the SSR module runner *before* this
        // dynamic import runs → "Vite module runner has been closed". Swallow that;
        // OS process exit still tears down sockets/DB handles.
        // Final WAL truncation: the periodic housekeeping checkpoints PASSIVE, which
        // writes frames back but leaves the WAL at its high-water mark. TRUNCATE
        // resets the file, so a stopped container carries no oversized -wal into
        // the next boot.
        try {
          const { getDb } = await loadDbModule();
          const { truncateWalBeforeShutdown } = await import("./server/wal-shutdown");
          truncateWalBeforeShutdown(getDb() as never, logger);
        } catch (err) {
          if (!isViteRunnerClosedError(err)) logger.debug("WAL truncation skipped:", err);
        }

        try {
          const { shutdownSystem } = await loadDbModule();
          await shutdownSystem();
        } catch (err) {
          if (isViteRunnerClosedError(err)) {
            logger.debug(
              "Graceful DB shutdown skipped — Vite SSR runner already closed (normal on Ctrl+C in dev).",
            );
          } else {
            logger.error("Error during graceful DB shutdown:", err);
          }
        }

        clearTimeout(shutdownTimeout);
        logger.info("✅ All systems finalized. Exit.");
      } catch (err) {
        clearTimeout(shutdownTimeout);
        if (!isViteRunnerClosedError(err)) {
          logger.error("Graceful shutdown failed:", err);
        }
      } finally {
        process.exit(0);
      }
    };

    // Fire-and-forget with .catch so rejections never surface as unhandled
    process.on("SIGTERM", () => {
      void handleSignal("SIGTERM").catch(() => process.exit(0));
    });
    process.on("SIGINT", () => {
      void handleSignal("SIGINT").catch(() => process.exit(0));
    });

    // ✨ ENTERPRISE: Diagnostic Error Catching
    process.on("uncaughtException", (err) => {
      // Expected race while Vite tears down on Ctrl+C — don't FATAL-spam
      if (g.__SVELTY_SHUTTING_DOWN__ && isViteRunnerClosedError(err)) return;
      if (isViteRunnerClosedError(err)) {
        logger.debug("Ignored Vite module-runner exception during process teardown.");
        return;
      }
      logger.error("FATAL: Uncaught Exception:", err);
      process.stderr.write(`FATAL: Uncaught Exception: ${err}\n`);
      process.exit(255);
    });

    process.on("unhandledRejection", (reason) => {
      if (g.__SVELTY_SHUTTING_DOWN__ && isViteRunnerClosedError(reason)) return;
      // Signal order can reject before our flag is set
      if (isViteRunnerClosedError(reason)) {
        logger.debug("Ignored Vite module-runner rejection during process teardown.");
        return;
      }
      logger.error("FATAL: Unhandled Rejection:", reason);
      process.stderr.write(`FATAL: Unhandled Rejection: ${reason}\n`);
    });
  }
}

// Helper to dynamically wrap SvelteKit middleware inside a high-resolution tracing span
// 🚀 Pre-resolves the handle reference once (saves one function call per hook per request)
// 🚀 HOOK TIMING: Accumulates per-hook latency for diagnostics via getHookTimings().
const hookTimings = new Map<string, { count: number; total: number; min: number; max: number }>();

export function getHookTimings(): Record<
  string,
  { avg: number; min: number; max: number; count: number }
> {
  const result: Record<string, any> = {};
  for (const [name, t] of hookTimings) {
    result[name] = {
      avg: t.total / t.count,
      min: t.min,
      max: t.max,
      count: t.count,
    };
  }
  return result;
}

// 🚀 Hook timing and tracing add measurable overhead (Map ops, performance.now, traceSpan)
// on every request for every hook. This contributes to the "Middleware/Hooks over budget"
// (target <2ms full pipeline in exec matrix). Gate to diagnostics/benchmark only.
// Turbo path remains fast (1.6-2.1ms) because it short-circuits many later hooks.
const HOOK_TIMING_ENABLED = process.env.ENABLE_HOOK_TIMING === "1";

function wrapHandle(name: string, handleFnRef: () => Handle): Handle {
  // Resolve once at wrap time (pipeline build). Saves per-request function call overhead.
  const resolvedHandle = handleFnRef();
  if (!HOOK_TIMING_ENABLED) {
    // Zero-overhead path: pass the resolved handle straight into sequence().
    // An `async (input) => await resolvedHandle(input)` wrapper here adds one
    // extra promise hop per hook per request (15 hooks = 15 microtask layers).
    return resolvedHandle;
  }
  return async (input) => {
    const start = performance.now();
    try {
      return await traceSpan(`hook:${name}`, async () => await resolvedHandle(input));
    } finally {
      const elapsed = performance.now() - start;
      let t = hookTimings.get(name);
      if (!t) {
        t = { count: 0, total: 0, min: Infinity, max: 0 };
        hookTimings.set(name, t);
      }
      t.count++;
      t.total += elapsed;
      if (elapsed < t.min) t.min = elapsed;
      if (elapsed > t.max) t.max = elapsed;
    }
  };
}

// 🚀 DYNAMIC PIPELINE DISPATCHER
// We don't pre-compile the sequence into a single const, instead we build it
// based on the current system state.
let cachedPipelineReady: Handle | null = null;
let cachedPipelineApi: Handle | null = null;
let cachedPipelineApiWrite: Handle | null = null;
let cachedPipelineSetup: Handle | null = null;

// 🛡️ AWAIT full middleware before building the READY pipeline: at boot,
// ensureFullMiddleware() loads the real hook modules asynchronously. Without
// the await, the first request can snapshot passThrough handlers into the
// cached pipeline — and wrapHandle() binds the resolved fn at wrap time, so
// security/rate-limit/auth would stay bypassed until a setup-state change or
// process restart.
const getPipeline = async (lane?: RequestLane): Promise<Handle> => {
  if (setupComplete) {
    if (!fullMiddlewareInitialized) {
      await ensureFullMiddleware();
    }
    const isTestMode = process.env.TEST_MODE === "true";

    // API lanes skip page-only hooks (redirects / AEO / user-preferences).
    // Auth, WAF, rate-limit, and RBAC stay in place.
    // Writes skip turbo-get (GET-only) and token-resolution (writes do not rewrite response templates).
    if (lane === RequestLane.API_WRITE) {
      if (!cachedPipelineApiWrite) {
        const handlers: Handle[] = [wrapHandle("turbo-pipeline", () => handleTurboPipeline)];
        if (isTestMode) {
          handlers.push(wrapHandle("test-isolation", () => handleTestIsolation));
        }
        handlers.push(
          wrapHandle("security", () => handleSecurity),
          wrapHandle("rate-limit", () => handleRateLimit),
          wrapHandle("system-state", () => handleSystemState),
          wrapHandle("compression", () => handleCompression),
          wrapHandle("authentication", () => handleAuthentication),
          wrapHandle("authorization", () => handleAuthorization),
          wrapHandle("local-context", () => handleLocalContext),
          wrapHandle("audit-logging", () => handleAuditLogging),
          wrapHandle("api-requests", () => handleApiRequests),
        );
        cachedPipelineApiWrite = sequence(...handlers);
      }
      return cachedPipelineApiWrite;
    }
    // Reads skip rate-limit (mutations only) and audit-logging (mutations only)
    if (lane === RequestLane.API_READ || lane === RequestLane.HYPER_TURBO) {
      if (!cachedPipelineApi) {
        const handlers: Handle[] = [wrapHandle("turbo-pipeline", () => handleTurboPipeline)];
        if (isTestMode) {
          handlers.push(wrapHandle("test-isolation", () => handleTestIsolation));
        }
        handlers.push(
          wrapHandle("security", () => handleSecurity),
          wrapHandle("system-state", () => handleSystemState),
          wrapHandle("turbo-get", () => handleTurboGet),
          wrapHandle("compression", () => handleCompression),
          wrapHandle("authentication", () => handleAuthentication),
          wrapHandle("authorization", () => handleAuthorization),
          wrapHandle("local-context", () => handleLocalContext),
          wrapHandle("api-requests", () => handleApiRequests),
          wrapHandle("token-resolution", () => handleTokenResolution),
        );
        cachedPipelineApi = sequence(...handlers);
      }
      return cachedPipelineApi;
    }
    if (!cachedPipelineReady) {
      const handlers: Handle[] = [wrapHandle("turbo-pipeline", () => handleTurboPipeline)];
      if (isTestMode) {
        handlers.push(wrapHandle("test-isolation", () => handleTestIsolation));
      }
      handlers.push(
        wrapHandle("security", () => handleSecurity),
        wrapHandle("rate-limit", () => handleRateLimit),
        wrapHandle("system-state", () => handleSystemState),
        wrapHandle("turbo-get", () => handleTurboGet),
        wrapHandle("redirects", () => handleRedirects),
        wrapHandle("compression", () => handleCompression),
        wrapHandle("user-preferences", () => handleUserPreferences),
        wrapHandle("authentication", () => handleAuthentication),
        wrapHandle("authorization", () => handleAuthorization),
        wrapHandle("local-context", () => handleLocalContext),
        wrapHandle("audit-logging", () => handleAuditLogging),
        wrapHandle("api-requests", () => handleApiRequests),
        wrapHandle("token-resolution", () => handleTokenResolution),
      );
      cachedPipelineReady = sequence(...handlers);
    }
    return cachedPipelineReady;
  } else {
    if (!cachedPipelineSetup) {
      cachedPipelineSetup = sequence(
        wrapHandle("turbo-pipeline", () => handleTurboPipeline),
        wrapHandle("compression", () => handleCompression),
      );
    }
    return cachedPipelineSetup;
  }
};

/**
 * 🛡️ GLOBAL SECURITY GUARD
 * Ensures that EVERY response (including 302 redirects, 404s, and 500 errors)
 * carries the full suite of security headers.
 *
 * Request Lane Router: O(1) classification for health/static/turbo fast-paths
 * before the full middleware sequence.
 */
function withLane(res: Response, lane: RequestLane): Response {
  res.headers.set("x-svelty-lane", lane);
  return res;
}

/** Route spec is only read by the middleware pipeline. The collection read hit never uses it. */
function attachRouteSpec(event: { url: URL; locals: App.Locals }): void {
  if (event.locals.routeSpec) return;
  event.locals.routeSpec = routeResourceStateMachine.classifyRouteSpec(event.url.pathname);
}

// ─── Operational Request Lane Router ───────────────────────────────────────
export const handle: Handle = async ({ event, resolve }) => {
  // 🛡️ GRACEFUL SHUTDOWN: refuse new incoming requests immediately while
  // in-flight requests drain and DB/WAL teardown runs.
  if ((globalThis as { __SVELTY_SHUTTING_DOWN__?: boolean }).__SVELTY_SHUTTING_DOWN__) {
    return new Response(JSON.stringify({ success: false, message: "Server is shutting down" }), {
      status: 503,
      headers: {
        "Content-Type": "application/json",
        Connection: "close",
        "Retry-After": "5",
      },
    });
  }

  const lane = classifyRequest(
    event.url,
    event.request.method,
    event.request.headers,
    event.locals,
  );
  (event.locals as any).lane = lane;

  // 📊 Request counter on the hot path (SV-079). One integer increment — no
  // allocation, no string building, O(1). Static asset lanes are skipped so the
  // monitor reports real traffic instead of every hashed chunk fetch.
  if (lane !== RequestLane.FAST_STATIC) {
    metricsService.incrementRequests(event.locals.tenantId);
  }

  if (lane === RequestLane.FAST_STATIC) {
    if (event.url.pathname === "/favicon.ico")
      return withLane(new Response(null, { status: 204 }), lane);
    const res = await resolve(event);
    res.headers.set("Cache-Control", "public, max-age=31536000, immutable");
    return withLane(res, lane);
  }

  const pathname = event.url.pathname;

  // 🚀 Health check early-exit dispatcher: skip policy, load-shedding, trace setup,
  // context, collection checks, and full pipeline. Probes must stay minimal and never shed.
  if (
    lane === RequestLane.HEALTH ||
    pathname === "/api/system/health" ||
    pathname === "/health" ||
    pathname === "/healthz" ||
    pathname === "/livez" ||
    pathname === "/readyz" ||
    pathname === "/_healthz"
  ) {
    inFlightRequests++;
    try {
      const state =
        (globalThis as any).__SYSTEM_OVERALL_STATE__ || (setupComplete ? "READY" : "SETUP");

      if (
        setupComplete &&
        (state === "IDLE" || (globalThis as any).__SYSTEM_OVERALL_STATE__ === undefined)
      ) {
        loadDbModule()
          .then(({ getDbInitPromise }) => {
            getDbInitPromise(false, "CORE").catch((err) =>
              logger.error("[System] Database init failed", err),
            );
          })
          .catch((err) => logger.error("[System] DB module load failed", err));
      }

      const isReady =
        state === "READY" || state === "WARMED" || state === "WARMING" || state === "DEGRADED";
      const isDbConnected = state !== "SETUP" && state !== "IDLE" && state !== "FAILED";

      const includeDiagnostics =
        event.url.searchParams.has("verbose") ||
        event.url.searchParams.has("hooks") ||
        event.url.searchParams.has("gc");

      // 🔒 SECURITY: diagnostics and (especially) `?gc` are internal-only. `?gc`
      // runs a synchronous stop-the-world GC on the main thread, so honoring it for
      // any unauthenticated request let a flood of `GET /health?gc=true` stall the
      // event loop (DoS); the diagnostic payload also leaked heap stats, hook
      // timings, GraphQL metrics and hardware details. Gate on TEST_MODE, the
      // benchmark flags, an explicit env opt-in, or the internal test secret
      // (which the benchmark/probe harnesses already send).
      const internalDiagnosticsAllowed =
        process.env.NODE_ENV !== "production" ||
        process.env.BENCHMARK === "true" ||
        process.env.BENCHMARK_PROFILE !== undefined ||
        process.env.HEALTH_DIAGNOSTICS === "true" ||
        (!!process.env.TEST_API_SECRET &&
          event.request.headers.get("x-test-secret") === process.env.TEST_API_SECRET);
      const diagnosticsEnabled = includeDiagnostics && internalDiagnosticsAllowed;

      const ready = isSystemReady();
      if (!diagnosticsEnabled) {
        const now = Date.now();
        if (cachedHealthUptimeAt < 0 || now - cachedHealthUptimeAt >= 200) {
          cachedHealthUptimeAt = now;
          cachedHealthUptimeStr = String(Math.round(process.uptime() * 1000) / 1000);
        }
        const rawDbType = process.env.DB_TYPE || "unknown";
        if (rawDbType !== cachedHealthDbType) {
          cachedHealthDbType = rawDbType;
          cachedHealthDbTypeJson = JSON.stringify(rawDbType);
        }
        const rawState = String(state);
        if (rawState !== cachedHealthState) {
          cachedHealthState = rawState;
          cachedHealthStateJson = JSON.stringify(rawState);
        }
        const fastBody = `{"status":"${isReady ? "healthy" : "unhealthy"}","overallStatus":${cachedHealthStateJson},"ready":${ready},"database":"${isDbConnected ? "connected" : "disconnected"}","timestamp":${now},"uptime":${cachedHealthUptimeStr},"dbType":${cachedHealthDbTypeJson}}`;
        return new Response(fastBody, { status: 200, headers: HEALTH_HEADERS_WITH_LANE });
      }

      const health: Record<string, unknown> = {
        status: isReady ? "healthy" : "unhealthy",
        overallStatus: state,
        ready,
        database: isDbConnected ? "connected" : "disconnected",
        timestamp: Date.now(),
        uptime: process.uptime(),
        dbType: process.env.DB_TYPE || "unknown",
      };

      if (diagnosticsEnabled) {
        if (event.url.searchParams.has("gc")) {
          if (typeof global !== "undefined" && (global as any).gc) (global as any).gc();
          if (typeof (globalThis as any).Bun !== "undefined" && (globalThis as any).Bun.gc) {
            (globalThis as any).Bun.gc(true);
          }
        }

        const mem = process.memoryUsage();
        const hooks = getHookTimings();
        health.memory = {
          rss: mem.rss,
          heapTotal: mem.heapTotal,
          heapUsed: mem.heapUsed,
          external: mem.external,
          arrayBuffers: mem.arrayBuffers,
        };
        if (Object.keys(hooks).length > 0) health.hooks = hooks;

        try {
          const { contentSystem } = await loadContentModule();
          health.content = contentSystem.getHealthStatus();
        } catch (error) {
          logger.debug("[hooks.server] suppressed error", error);
        }
        try {
          health.graphql = metricsService.getReport().graphql;
        } catch (error) {
          logger.debug("[hooks.server] suppressed error", error);
        }

        // 🖥️ HARDWARE: what THIS machine derived (pools, caches, workers,
        // compression) + the actionable heap-alignment verdict. Same payload the
        // turbo/dispatcher responders emit, so none of them can drift.
        health.hardware = hardwareDiagnostics(
          getHardwareProfile(),
          getHeapStatistics().heap_size_limit,
        );
      }

      const healthRes = Response.json(health, { headers: HEALTH_HEADERS });
      return withLane(healthRes, lane);
    } finally {
      inFlightRequests--;
    }
  }

  const { policy } = resolveRoutePolicy(pathname, event.request.method);
  (event.locals as { policy?: number }).policy = policy;
  if (hasPolicy(policy, Policy.STRIP_COOKIES)) {
    event.locals.user = null;
  }

  if (eventLoopShedder.isOverloaded) {
    const hasAuth = Boolean(
      event.locals.user ||
      event.request.headers.get("authorization") ||
      event.request.headers.get("cookie")?.includes("session"),
    );
    const shedPriority = classifyLoadShedPriority(pathname, event.request.method, hasAuth);
    if (eventLoopShedder.shouldShed(shedPriority)) {
      return withLane(eventLoopShedder.createShedResponse(), lane);
    }
  }

  // Warm collection point-read: turbo HIT or one findById. Misses used to
  // fall through ~9 async hooks + SvelteKit routing before the same SQL.
  if (
    (lane === RequestLane.HYPER_TURBO || lane === RequestLane.API_READ) &&
    isSimpleCollectionRead(event)
  ) {
    inFlightRequests++;
    try {
      return withLane(
        await tryCollectionReadLane({
          event,
          resolve: async (evt) => {
            attachRouteSpec(evt);
            const pipeline = await getPipeline(lane);
            return pipeline({ event: evt, resolve });
          },
        }),
        lane,
      );
    } finally {
      inFlightRequests--;
    }
  }

  // Warm collection create/update: WAF + CSRF + rate-limit + one persist.
  // Cold sessions fall through to the full API_WRITE sequence.
  if (lane === RequestLane.API_WRITE && isCollectionWriteLanePath(event)) {
    inFlightRequests++;
    try {
      return withLane(
        await tryCollectionWriteLane({
          event,
          resolve: async (evt) => {
            attachRouteSpec(evt);
            const pipeline = await getPipeline(lane);
            return pipeline({ event: evt, resolve });
          },
        }),
        lane,
      );
    } finally {
      inFlightRequests--;
    }
  }

  // Warm admin GraphQL POST. Same WAF, CSRF, session-risk, and rate limit as
  // the collection lane. Cold sessions and non-admins stay on API_WRITE.
  // The socket write lane stays off: this still enters through the SvelteKit handle.
  if (lane === RequestLane.API_WRITE && isGraphqlWriteLanePath(event)) {
    inFlightRequests++;
    try {
      return withLane(
        await tryGraphqlWriteLane({
          event,
          resolve: async (evt) => {
            attachRouteSpec(evt);
            const pipeline = await getPipeline(lane);
            return pipeline({ event: evt, resolve });
          },
        }),
        lane,
      );
    } finally {
      inFlightRequests--;
    }
  }

  // 🚀 HOT-SWAP CHECK: Dynamically synchronize setup state on every request
  const currentSetupState = currentSetupStateWithMemo(pathname);
  if (setupComplete !== currentSetupState) {
    logger.info(`🔄 System setup state change detected: ${setupComplete} -> ${currentSetupState}`);
    setupComplete = currentSetupState;
    cachedPipelineReady = null;
    cachedPipelineApi = null;
    cachedPipelineApiWrite = null;
    cachedPipelineSetup = null;
    if (setupComplete) {
      try {
        await ensureFullMiddleware();
      } catch (err) {
        logger.error("Failed to lazy-load full middleware:", err);
      }
    }
  }

  // 🚀 Fast-return for known static/missing paths (avoids ALL middleware + trace overhead)
  if (pathname === "/favicon.ico") {
    return withLane(new Response(null, { status: 204 }), lane);
  }

  inFlightRequests++;
  attachRouteSpec(event);
  // Reset per-request ID counters for deterministic SSR/hydration IDs
  resetIdCounters();
  const traceHeader = event.request.headers.get("x-svelty-trace");
  const traceEnabled = traceHeader === "true";
  // Lazy trace ID: the pipeline overwrites locals.requestId with its own
  // generateRequestId() anyway, so a pre-pipeline UUID is only needed when
  // tracing is enabled (99.9% of traffic gets a cheap sequential id).
  const traceId =
    (event.locals as any).requestId ||
    (traceEnabled ? generateUUID() : `r${(requestSeq++).toString(36)}`);

  // 🚀 Fast path: skip ALL trace/context overhead when tracing is disabled (99.9% of traffic)
  if (!traceEnabled) {
    (event.locals as any).requestId = traceId;
    try {
      const pipeline = await getPipeline(lane);
      const res = await pipeline({ event, resolve });
      return withLane(res, lane);
    } catch (err: any) {
      if (!isRedirect(err)) {
        logger.error(`[Guard] Unhandled error in middleware chain:`, err);
        const errorResponse = handleApiError(err, event);
        applyAllSecurityHeaders(
          errorResponse.headers,
          event.url.protocol === "https:",
          event.request.headers.get("Origin"),
          event.url.pathname,
        );
        return withLane(errorResponse, lane);
      }
      throw err;
    } finally {
      inFlightRequests--;
    }
  }

  return runWithContext(
    {
      requestId: traceId,
      abortSignal: event.request.signal,
    },
    () => {
      return runWithTrace(traceId, traceEnabled, async () => {
        try {
          const pipeline = await getPipeline(lane);
          const response = await pipeline({ event, resolve });

          if (traceEnabled) {
            const trace = getTrace();
            if (trace) {
              response.headers.set("x-svelty-trace-id", trace.traceId);
              response.headers.set("x-svelty-trace-spans", JSON.stringify(trace.spans));
            }
          }
          return withLane(response, lane);
        } catch (err: any) {
          if (isRedirect(err)) {
            throw err;
          }

          logger.error(`[Guard] Unhandled error in middleware chain:`, err);

          const errorResponse = handleApiError(err, event);

          applyAllSecurityHeaders(
            errorResponse.headers,
            event.url.protocol === "https:",
            event.request.headers.get("Origin"),
            event.url.pathname,
          );

          if (traceEnabled) {
            const trace = getTrace();
            if (trace) {
              errorResponse.headers.set("x-svelty-trace-id", trace.traceId);
              errorResponse.headers.set("x-svelty-trace-spans", JSON.stringify(trace.spans));
            }
          }

          return withLane(errorResponse, lane);
        } finally {
          inFlightRequests--;
        }
      });
    },
  );
};

// --- Global Error Handler (SvelteKit v3 compatible) ---
/**
 * Catches ALL unhandled errors from page loads, API routes, and server functions.
 * Single source of truth for production error logging.
 *
 * 🚀 SK3: the input is a discriminated `CaughtError & { event }`. `input.error` is NOT
 * the thrown `HttpError` — for `kind: "app"` it is the **body** passed to
 * `error(status, body)`, for `"framework"`/`"validation"` a `{ status, message }`, and
 * for `"unknown"` the raw thrown value (an `AppError` from `raise()` carries its own
 * `status`/`code`). Reading the old `error.body`/`error.status` shape produced
 * `"[object Object]"` and forced every status to 500 — do not reintroduce it.
 */
// NOTE: This hook is intentionally SYNCHRONOUS. SvelteKit cannot apply an async
// `handleError` to errors thrown while *rendering* unless the Svelte compiler's
// `experimental.async` is enabled — with an async hook those errors are replaced
// by a generic object ("handle_error_async_without_async_svelte"). Keeping it
// sync means render errors (e.g. a stale module import) are logged with their
// real message instead of being masked. There is no async work in this hook.
export const handleError: HandleServerError = (input) => {
  const { kind, error, event } = input;

  let status = 500;
  let code = "HTTP_500";
  let message = "Internal Error";

  if (kind === "app") {
    // In SvelteKit, `error` for an app error carries `{ status, message, ... }`
    const body = (error ?? {}) as {
      message?: string;
      code?: string;
      __sveltyCode?: string;
      status?: number;
    };
    if (typeof body.status === "number") {
      status = body.status;
    } else if (typeof (input as any).status === "number") {
      status = (input as any).status;
    }
    message = body.message || "Internal Error";
    code = body.__sveltyCode || body.code || `HTTP_${status}`;
  } else {
    // "framework" / "validation" carry `{ status, message }`; "unknown" is anything
    // thrown by our code (AppError from raise() exposes `status` + `code`).
    const structured = error as { status?: number; message?: string; code?: string } | null;
    message = error instanceof Error ? error.message : (structured?.message ?? String(error ?? ""));
    if (typeof structured?.status === "number") status = structured.status;
    code = structured?.code || `HTTP_${status}`;
  }

  logger.error(`[GlobalError] ${code} — ${message}`, {
    path: event?.url?.pathname,
    method: event?.request?.method,
    userId: event?.locals?.user?._id,
    tenantId: event?.locals?.tenantId,
    status,
    stack: error instanceof Error ? error.stack : undefined,
  });

  const isDevOrTest =
    process.env.TEST_MODE === "true" ||
    process.env.PLAYWRIGHT_TEST === "true" ||
    process.env.NODE_ENV !== "production";

  // App and framework errors are already safe to expose to users per SvelteKit docs
  const safeMessage =
    kind === "app" || kind === "framework" || kind === "validation" || isDevOrTest
      ? message || "Internal Error"
      : "Internal Error";

  return {
    status,
    message: safeMessage,
    code,
  };
};

// --- Utility Functions for External Use ---
export const getHealthMetrics = () => metricsService.getReport();

// Re-export turbo-auth cache invalidation helper
export { invalidateTurboAuthForUser } from "./hooks/handle-turbo-get";

import { TokenRegistry } from "@src/services/token/engine";

// 🚀 Register server-side token resolver for site settings without polluting client bundle
TokenRegistry.setSiteResolver(async () => {
  const { getAllSettings } = await loadSettingsServiceModule();
  return await getAllSettings();
});

// Boot profile: every static import in this file (and the module body above) has
// finished evaluating. The next phase is the first request's DB init.
markBoot("hooks-evaluated");
