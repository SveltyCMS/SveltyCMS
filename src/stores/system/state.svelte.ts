/**
 * @file src/stores/system/state.svelte.ts
 * @description Core state management for the SveltyCMS system.
 *
 * Features:
 * - Centralized state management for the SveltyCMS system
 * - Service health monitoring and state transitions
 * - Performance metrics tracking and anomaly detection
 * - Self-learning state machine with adaptive calibration
 * - Setup benchmarking and performance tracking
 * - 🚀 Hot-path caching: isSystemReady() result cached until state transitions
 */

import { logger } from "@utils/logger";
import type {
  ServiceHealth,
  ServiceName,
  ServicePerformanceMetrics,
  ServiceStatus,
  SystemState,
  SystemStateStore,
} from "./types";
export type { ServiceName };

import { initialState, initialServiceMetrics } from "./config";
import { calibrateAnomalyThresholds, detectAnomalies, saveCurrentMetrics } from "./metrics";
import { getGlobal, setGlobal } from "@src/utils/native-utils";

// Fallback $state rune for non-Vite execution environments (Bun/Node direct scripts)
try {
  if (typeof (globalThis as { $state?: unknown }).$state === "undefined") {
    (globalThis as { $state?: unknown }).$state = Object.assign((v: unknown) => v, {
      raw: (v: unknown) => v,
      snapshot: (v: unknown) => v,
      eager: (v: unknown) => v,
    });
  }
} catch {
  // Svelte dev runtime defines a throwing getter on globalThis.$state; ignore in client builds
}

// 🚀 MODULE-LEVEL STATE MIRRORS: primitive values stored directly on globalThis.
// Eliminates reactive proxy-chain traversal (`getSystemState().services.cacheWarming?.status`)
// on every gatekeeper check (`isSystemReady()` runs on the hot path of every HTTP request).
// Synchronized on every state mutation (`set`, `patch`, `updateService`).
const OVERALL_STATE_KEY = "__SYSTEM_OVERALL_STATE__";
const CACHE_WARMING_INIT_KEY = "__SYSTEM_CACHE_WARMING_INIT__";

/** Returns the module-level overall state — zero overhead, no object access */
export function getOverallState(): SystemState {
  return getGlobal(OVERALL_STATE_KEY, "IDLE");
}

/** Returns readiness — two primitive reads, zero proxy traps, zero object traversal */
export function isSystemReady(): boolean {
  if (process.env.TEST_MODE === "true" && process.env.SKIP_GATEKEEPER === "true") {
    return true;
  }
  if (getGlobal(CACHE_WARMING_INIT_KEY, false)) {
    return false;
  }
  const s = getOverallState();
  return s === "READY" || s === "WARMED" || s === "WARMING" || s === "DEGRADED";
}

/** Synchronize module-level primitive mirrors after state changes */
function syncStateMirrors(state: SystemStateStore) {
  setGlobal(OVERALL_STATE_KEY, state.overallState);
  setGlobal(CACHE_WARMING_INIT_KEY, state.services.cacheWarming?.status === "initializing");
}

// Svelte 5 Reactive Class for Enterprise Performance (uses $state.raw to avoid deep Proxy traps)
export class SystemStateContainer {
  #state = $state.raw(initialState);
  #listeners = new Set<(v: SystemStateStore) => void>();

  #notify() {
    for (const fn of this.#listeners) {
      try {
        fn(this.#state);
      } catch (err) {
        logger.error("[SystemState] Listener notification error:", err);
      }
    }
  }

  get state() {
    return this.#state;
  }
  set state(val) {
    this.#state = val;
    syncStateMirrors(val);
  }

  // $derived overall state for zero-tax computation
  get overall() {
    return deriveOverallState(this.#state.services);
  }

  /**
   * Observer subscription for reactive or non-reactive listeners.
   * Immediately yields current state, then notifies on state mutation.
   */
  subscribe(fn: (v: SystemStateStore) => void): () => void {
    this.#listeners.add(fn);
    try {
      fn(this.#state);
    } catch (err) {
      logger.error("[SystemState] Initial subscriber error:", err);
    }
    return () => {
      this.#listeners.delete(fn);
    };
  }

  update(fn: (v: SystemStateStore) => SystemStateStore) {
    const next = fn(this.#state);
    this.set(next);
  }

  set(val: SystemStateStore) {
    this.#state = val;
    syncStateMirrors(val);
    this.#notify();
  }

  // High-performance immutable shallow update (triggers $state.raw cleanly)
  patch(partial: Partial<SystemStateStore>) {
    const merged: SystemStateStore = { ...this.#state, ...partial };
    merged.overallState = deriveOverallState(merged.services);
    this.set(merged);
  }

  updateService(name: keyof SystemStateStore["services"], health: Partial<ServiceStatus>) {
    const current = this.#state.services[name] || {
      status: "initializing",
      message: "Starting...",
      lastChecked: Date.now(),
      metrics: { ...initialServiceMetrics },
    };
    const nextServices = {
      ...this.#state.services,
      [name]: {
        ...current,
        ...health,
        lastChecked: Date.now(),
      },
    };
    // 🚀 OPTIMIZATION: Only recalculate overall state if a critical service or status changed.
    const isCritical = name === "database" || name === "auth";
    const overallState =
      isCritical || current.status !== health.status
        ? deriveOverallState(nextServices)
        : this.#state.overallState;
    this.set({
      ...this.#state,
      services: nextServices,
      overallState,
    });
  }
}

const SYSTEM_CONTAINER_KEY = "__SYSTEM_STATE_CONTAINER__";

if (!getGlobal(SYSTEM_CONTAINER_KEY)) {
  setGlobal(SYSTEM_CONTAINER_KEY, new SystemStateContainer());
}
export const system: SystemStateContainer = getGlobal(SYSTEM_CONTAINER_KEY);
export const systemStateStore = system;

/**
 * Centralized helper for transitioning a service's state and updating metrics.
 * This reduces code duplication and ensures consistent state transitions.
 */
function transitionServiceState(
  state: SystemStateStore,
  serviceName: keyof SystemStateStore["services"],
  newStatus: ServiceHealth,
  message: string,
  error?: string,
): SystemStateStore {
  const now = Date.now();

  // 🚀 HARDENING: Defensive check for missing services
  if (!state.services[serviceName]) {
    state.services[serviceName] = {
      status: "initializing",
      message: "Auto-registered during transition",
      metrics: { ...initialServiceMetrics },
    };
  }

  const service = state.services[serviceName];
  const metrics: ServicePerformanceMetrics = { ...service.metrics };

  // Log only on transition
  if (service.status !== newStatus) {
    const isQuiet =
      (typeof globalThis !== "undefined" &&
        (globalThis as { __SVELTY_QUIET__?: unknown }).__SVELTY_QUIET__) ||
      (typeof process !== "undefined" &&
        (process.env.QUIET === "true" || process.env.BENCHMARK === "true"));

    if (!isQuiet) {
      logger.debug(
        `[ServiceTransition] ${serviceName}: ${service.status} → ${newStatus} (${message})`,
      );
    }
  }

  // Track initialization completion
  if (
    newStatus === "healthy" &&
    service.status === "initializing" &&
    metrics.initializationStartedAt
  ) {
    const duration = now - metrics.initializationStartedAt;
    metrics.initializationCompletedAt = now;
    metrics.initializationDuration = duration;

    // Update running statistics with EMA (Exponential Moving Average)
    const alpha = 0.2; // Fixed smoothing factor for stable long-term behavior
    if (metrics.averageInitTime) {
      metrics.averageInitTime = alpha * duration + (1 - alpha) * metrics.averageInitTime;
      metrics.minInitTime = Math.min(metrics.minInitTime ?? duration, duration);
      metrics.maxInitTime = Math.max(metrics.maxInitTime ?? duration, duration);
    } else {
      metrics.averageInitTime = duration;
      metrics.minInitTime = duration;
      metrics.maxInitTime = duration;
    }

    logger.info(`✓ Service ${serviceName} initialized in ${duration}ms`, {
      average: metrics.averageInitTime.toFixed(2),
      min: metrics.minInitTime,
      max: metrics.maxInitTime,
    });

    // Track startup timing history. Previously never populated, which left
    // `calibrateAnomalyThresholds` (requires count >= 5) permanently inert and
    // the `slow_startup`/`degrading_performance` anomaly branches unreachable.
    const previousStartupAvg = metrics.stateTimings.startup.avgTime;
    const startup = {
      ...metrics.stateTimings.startup,
      count: metrics.stateTimings.startup.count + 1,
      lastTime: duration,
      minTime:
        metrics.stateTimings.startup.minTime === undefined
          ? duration
          : Math.min(metrics.stateTimings.startup.minTime, duration),
      maxTime:
        metrics.stateTimings.startup.maxTime === undefined
          ? duration
          : Math.max(metrics.stateTimings.startup.maxTime, duration),
    };
    startup.avgTime = previousStartupAvg
      ? alpha * duration + (1 - alpha) * previousStartupAvg
      : duration;
    startup.trend = !previousStartupAvg
      ? "stable"
      : duration > previousStartupAvg * 1.2
        ? "degrading"
        : duration < previousStartupAvg * 0.8
          ? "improving"
          : "stable";
    metrics.stateTimings = { ...metrics.stateTimings, startup };

    metrics.consecutiveFailures = 0;
  }

  // Track failures - increment on every unhealthy status
  if (newStatus === "unhealthy") {
    metrics.consecutiveFailures++;
    metrics.failureCount++;

    // Log only on transition to unhealthy
    if (service.status !== "unhealthy") {
      metrics.lastFailureAt = now;
      logger.warn(
        `Service ${serviceName} became unhealthy (failure #${metrics.failureCount}, consecutive: ${metrics.consecutiveFailures})`,
        {
          error,
        },
      );
    }
  }

  // Track recovery
  if (newStatus === "healthy" && service.status === "unhealthy") {
    logger.info(`✓ Service ${serviceName} recovered from failure`);
    metrics.consecutiveFailures = 0;
  }

  // Update health check timestamp
  metrics.healthCheckCount++;
  metrics.lastHealthCheckAt = now;

  const updatedState: SystemStateStore = {
    ...state,
    services: {
      ...state.services,
      [serviceName]: {
        status: newStatus,
        message,
        lastChecked: now,
        ...(error && { error }),
        metrics,
      },
    },
    lastStateChange: now,
  };

  // Derive the new overall system state from the updated service statuses
  const derivedState = deriveOverallState(updatedState.services);
  updatedState.overallState = derivedState;

  // Track successful initialization if state auto-derived to READY from INITIALIZING
  if (
    derivedState === "READY" &&
    state.overallState === "INITIALIZING" &&
    state.performanceMetrics.totalInitializations > 0
  ) {
    const duration = state.initializationStartedAt ? now - state.initializationStartedAt : 0;
    updatedState.performanceMetrics = {
      ...state.performanceMetrics,
      successfulInitializations: state.performanceMetrics.successfulInitializations + 1,
      lastInitDuration: duration,
    };
    logger.info(`✓ System auto-transitioned to READY (initialization completed in ${duration}ms)`);
  }

  return updatedState;
}

/**
 * Start tracking initialization for a service
 */
export function startServiceInitialization(serviceName: keyof SystemStateStore["services"]): void {
  const now = Date.now();
  system.update((state) => {
    const service = state.services[serviceName];
    return {
      ...state,
      services: {
        ...state.services,
        [serviceName]: {
          ...service,
          status: "initializing" as ServiceHealth,
          metrics: {
            ...service.metrics,
            initializationStartedAt: now,
            restartCount:
              service.metrics.restartCount + (service.metrics.initializationStartedAt ? 1 : 0),
          },
        },
      },
    };
  });
}

/**
 * Update a specific service's health status with performance tracking
 */
export function updateServiceHealth(
  serviceName: keyof SystemStateStore["services"],
  status: ServiceHealth,
  message: string,
  error?: string,
): void {
  // Use the centralized transition helper
  system.update((state) => {
    const updatedState = transitionServiceState(state, serviceName, status, message, error);

    // --- Post-transition side effects (now inside update for state consistency) ---

    // Update uptime metrics after state change
    const service = updatedState.services[serviceName];
    const metrics = service.metrics;

    // Calculate uptime percentage
    if (metrics.healthCheckCount > 0) {
      const healthyChecks = metrics.healthCheckCount - metrics.failureCount;
      metrics.uptimePercentage = (healthyChecks / metrics.healthCheckCount) * 100;
    }

    return updatedState;
  });

  // Post-update side effects that need the store to be stable
  const state = getSystemState();
  const updatedService = state.services[serviceName];

  // Auto-calibrate thresholds periodically (every 10 health checks)
  const currentMetrics = updatedService.metrics;
  if (currentMetrics.healthCheckCount > 0 && currentMetrics.healthCheckCount % 10 === 0) {
    calibrateAnomalyThresholds(serviceName, systemStateStore);
    saveCurrentMetrics(systemStateStore);
  }

  // Detect and report anomalies (Only if system is fully ready/warmed to avoid false positives during setup)
  if (state.overallState !== "INITIALIZING" && state.overallState !== "SETUP") {
    const anomalies = detectAnomalies(serviceName, state);
    if (anomalies.some((a) => a.severity === "critical" || a.severity === "high")) {
      logger.error(
        `🚨 ${anomalies.length} anomal${anomalies.length > 1 ? "ies" : "y"} detected for ${serviceName}`,
      );
    }
  }
}

/**
 * Set the overall system state with transition tracking
 */
export function setSystemState(state: SystemState, reason?: string): void {
  const now = Date.now();

  system.update((current) => {
    const transition = {
      from: current.overallState,
      to: state,
      timestamp: now,
      ...(reason && { reason }),
    };

    // Keep last 50 transitions for analysis
    const stateTransitions = [...current.performanceMetrics.stateTransitions, transition].slice(
      -50,
    );

    // Track initialization metrics
    const performanceMetrics = {
      ...current.performanceMetrics,
      stateTransitions,
    };

    if (state === "INITIALIZING" && current.overallState !== "INITIALIZING") {
      performanceMetrics.totalInitializations++;
    }

    if (
      state === "READY" &&
      current.overallState !== "READY" &&
      performanceMetrics.totalInitializations > 0
    ) {
      const duration = current.initializationStartedAt ? now - current.initializationStartedAt : 0;
      performanceMetrics.successfulInitializations++;
      performanceMetrics.lastInitDuration = duration;

      // Update running statistics
      if (performanceMetrics.averageTotalInitTime) {
        const count = performanceMetrics.successfulInitializations;
        performanceMetrics.averageTotalInitTime =
          (performanceMetrics.averageTotalInitTime * (count - 1) + duration) / count;
        performanceMetrics.minTotalInitTime = Math.min(
          performanceMetrics.minTotalInitTime ?? duration,
          duration,
        );
        performanceMetrics.maxTotalInitTime = Math.max(
          performanceMetrics.maxTotalInitTime ?? duration,
          duration,
        );
      } else {
        performanceMetrics.averageTotalInitTime = duration;
        performanceMetrics.minTotalInitTime = duration;
        performanceMetrics.maxTotalInitTime = duration;
      }

      logger.info(`🚀 System initialization completed in ${duration}ms`, {
        average: performanceMetrics.averageTotalInitTime.toFixed(2),
        min: performanceMetrics.minTotalInitTime,
        max: performanceMetrics.maxTotalInitTime,
        successRate: `${((performanceMetrics.successfulInitializations / performanceMetrics.totalInitializations) * 100).toFixed(1)}%`,
      });
    }

    if (state === "FAILED" && current.overallState === "INITIALIZING") {
      performanceMetrics.failedInitializations++;
    }

    logger.info(`System state changed: ${current.overallState} → ${state}`, {
      reason,
    });

    return {
      ...current,
      overallState: state,
      lastStateChange: now,
      performanceMetrics,
      ...(state === "INITIALIZING" && { initializationStartedAt: now }),
      ...(state === "READY" &&
        current.initializationStartedAt && { initializationCompletedAt: now }),
    };
  });
}

// Single-pass O(N) derivation of overall system state (zero temporary array allocations).
function deriveOverallState(services: SystemStateStore["services"]): SystemState {
  let anyMaintenance = false;
  let anyRecovery = false;
  let criticalUnhealthy = false;
  let criticalInitializing = false;
  let allHealthyOrSkipped = true;
  let anyUnhealthy = false;
  let anyInitializing = false;

  for (const key in services) {
    const svc = services[key as ServiceName];
    if (!svc) continue;
    const { status } = svc;
    const isCritical = key === "database" || key === "auth";

    if (status === "maintenance") {
      anyMaintenance = true;
      break;
    }
    if (isCritical) {
      if (status === "initializing" && svc.message?.includes("recovery")) {
        anyRecovery = true;
      } else if (status === "unhealthy") {
        criticalUnhealthy = true;
      } else if (status === "initializing") {
        criticalInitializing = true;
      }
    }
    if (status !== "healthy" && status !== "skipped") {
      allHealthyOrSkipped = false;
    }
    if (status === "unhealthy") anyUnhealthy = true;
    if (status === "initializing") anyInitializing = true;
  }

  if (anyMaintenance) return "MAINTENANCE";
  if (anyRecovery) return "RECOVERY";
  if (criticalUnhealthy) return "FAILED";
  if (criticalInitializing) return "INITIALIZING";
  if (services.widgets?.status === "skipped" && services.themeManager?.status === "skipped") {
    return "SETUP";
  }
  if (allHealthyOrSkipped) return "WARMED";
  if (anyUnhealthy) return "DEGRADED";
  if (anyInitializing) return "WARMING";
  return "READY";
}

// Get the current system state (synchronous)
export function getSystemState(): SystemStateStore {
  return system.state;
}

// isSystemReady() is defined at module level (see top of file) for zero-overhead access

// Check if a specific service is healthy (synchronous)
export function isServiceHealthy(serviceName: ServiceName): boolean {
  const state = getSystemState();
  return state.services[serviceName].status === "healthy";
}

// Reset system state to IDLE (used for shutdown or reinitialization)
export function resetSystemState(): void {
  logger.info("Resetting system state to IDLE");
  system.set({
    ...initialState,
    services: { ...initialState.services },
    lastStateChange: Date.now(),
  });
}

// Backward-compatible observer object for system state (for components/subscribers)
export const systemState = system;

/**
 * Overall system state observer.
 * Exposes .subscribe(fn) for event-driven readiness detection without legacy stores.
 */
export const overallState = {
  subscribe(fn: (state: SystemState) => void): () => void {
    return system.subscribe((st) => fn(st.overallState));
  },
};

// NOTE: The former granular `derived()` exports (isReady, isInitializing,
// isServing, isWarmed, isFailed, isDegraded, servicesStatus, databaseStatus,
// authStatus, cacheStatus, contentSystemStatus, themeManagerStatus) were
// removed — they were unreferenced legacy `svelte/store` bridges (AGENTS.md §1
// forbids legacy stores). Use the rune container (`system`),
// `getOverallState()`, or `isSystemReady()` instead.
