/**
 * @file src/stores/system/config.ts
 * @description Configuration and initial state for the system state machine.
 */

import { deepClone } from "@utils/native-utils";
import type { AnomalyThresholds, ServicePerformanceMetrics, SystemStateStore } from "./types";

// --- Default Anomaly Thresholds ---
// These are the initial values before self-calibration kicks in.
const DEFAULT_ANOMALY_THRESHOLDS: AnomalyThresholds = {
  maxStartupTime: 5000, // 5 seconds default
  maxShutdownTime: 2000, // 2 seconds default
  maxConsecutiveFailures: 3,
  minUptimePercentage: 95,
  maxLatency: 50, // 50ms default threshold for Enterprise Readiness
  calibrationCount: 0,
};

// --- Initial State Objects ---

// Initial metrics for a new service.
export const initialServiceMetrics: ServicePerformanceMetrics = {
  healthCheckCount: 0,
  failureCount: 0,
  restartCount: 0,
  consecutiveFailures: 0,
  uptimePercentage: 100,
  stateTimings: {
    startup: { count: 0, trend: "unknown" },
    shutdown: { count: 0, trend: "unknown" },
    idle: { count: 0, totalTime: 0 },
    active: { count: 0, totalTime: 0 },
  },
  lastLatency: 0,
  averageLatency: 0,
  anomalyThresholds: { ...DEFAULT_ANOMALY_THRESHOLDS },
};

// Initial state for the entire system store.
export const initialState: SystemStateStore = {
  overallState: "IDLE",
  services: {
    database: {
      status: "initializing",
      message: "Not initialized",
      metrics: deepClone(initialServiceMetrics),
    },
    auth: {
      status: "initializing",
      message: "Not initialized",
      metrics: deepClone(initialServiceMetrics),
    },
    cache: {
      status: "initializing",
      message: "Not initialized",
      metrics: deepClone(initialServiceMetrics),
    },
    media: {
      status: "initializing",
      message: "Not initialized",
      metrics: deepClone(initialServiceMetrics),
    },
    contentSystem: {
      status: "initializing",
      message: "Not initialized",
      metrics: deepClone(initialServiceMetrics),
    },
    themeManager: {
      status: "initializing",
      message: "Not initialized",
      metrics: deepClone(initialServiceMetrics),
    },
    widgets: {
      status: "initializing",
      message: "Not initialized",
      metrics: deepClone(initialServiceMetrics),
    },
    search: {
      status: "initializing",
      message: "Not initialized",
      metrics: deepClone(initialServiceMetrics),
    },
    cacheWarming: {
      // 🔴 FIX 9 (readiness gate): default to "skipped" so tests / non-db-init boots
      // (setup phase, watch-only, etc.) are NOT blocked by a warming service that never
      // starts. Only the real db-init boot flips it to "initializing" → "healthy".
      status: "skipped",
      message: "Not warmed (no boot warm-up)",
      metrics: deepClone(initialServiceMetrics),
    },
  },
  performanceMetrics: {
    totalInitializations: 0,
    successfulInitializations: 0,
    failedInitializations: 0,
    recoveryCount: 0,
    stateTransitions: [],
  },
};
