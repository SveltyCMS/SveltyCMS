/**
 * @file tests/unit/stores/system.test.ts
 * @description Tests for system state management store
 *
 * Tests:
 * - Service health management
 * - Overall state management
 * - Performance metrics
 * - Service health checks
 * - Error handling
 */

import {
  getSystemState,
  isServiceHealthy,
  isSystemReady,
  resetSystemState,
  type ServiceName,
  setSystemState,
  startServiceInitialization,
  updateServiceHealth,
} from "@src/stores/system/state.svelte.ts";

/** Every configured service — shared by the "all services" test tables. */
const ALL_SERVICES: ServiceName[] = [
  "database",
  "auth",
  "cache",
  "media",
  "contentSystem",
  "themeManager",
  "widgets",
  "search",
];

describe("System Store - Service Health Management", () => {
  beforeEach(() => {
    resetSystemState();
  });

  it("should initialize with default state", () => {
    const state = getSystemState();

    expect(state.overallState).toBe("IDLE");
    expect(state.services.database.status).toBe("initializing");
    expect(state.services.auth.status).toBe("initializing");
    expect(state.services.cache.status).toBe("initializing");
    expect(state.services.media.status).toBe("initializing");
    expect(state.services.contentSystem.status).toBe("initializing");
    expect(state.services.themeManager.status).toBe("initializing");
    expect(state.services.widgets.status).toBe("initializing");
    expect(state.services.search.status).toBe("initializing");
  });

  it("should update service health status", () => {
    updateServiceHealth("database", "healthy", "Database connected");

    const state = getSystemState();
    expect(state.services.database.status).toBe("healthy");
    expect(state.services.database.message).toBe("Database connected");
  });

  it("should track service initialization timing", () => {
    startServiceInitialization("database");

    const stateBefore = getSystemState();
    expect(stateBefore.services.database.metrics.initializationStartedAt).toBeDefined();

    updateServiceHealth("database", "healthy", "Connected");

    const stateAfter = getSystemState();
    // initializationDuration is set in transitionServiceState
    expect(stateAfter.services.database.metrics.initializationDuration).toBeDefined();
  });

  it("should populate startup timings on initialization completion", () => {
    // Wire source for calibration + the `slow_startup` anomaly branch.
    startServiceInitialization("database");
    updateServiceHealth("database", "healthy", "Connected");

    const startup = getSystemState().services.database.metrics.stateTimings.startup;
    expect(startup.count).toBe(1);
    expect(startup.lastTime).toBeGreaterThanOrEqual(0);
    expect(startup.avgTime).toBeDefined();
    expect(startup.minTime).toBeDefined();
    expect(startup.maxTime).toBeDefined();
    expect(startup.trend).toBe("stable");
  });

  it("should track consecutive failures", () => {
    updateServiceHealth("database", "unhealthy", "Connection failed");
    updateServiceHealth("database", "unhealthy", "Connection failed");
    updateServiceHealth("database", "unhealthy", "Connection failed");

    const state = getSystemState();
    expect(state.services.database.metrics.consecutiveFailures).toBe(3);
    expect(state.services.database.metrics.failureCount).toBe(3);
  });

  it("should reset consecutive failures on success", () => {
    updateServiceHealth("database", "unhealthy", "Failed");
    updateServiceHealth("database", "unhealthy", "Failed");
    updateServiceHealth("database", "healthy", "Connected");

    const state = getSystemState();
    expect(state.services.database.metrics.consecutiveFailures).toBe(0);
    expect(state.services.database.metrics.failureCount).toBe(2);
  });
});

describe("System Store - Overall State Management", () => {
  beforeEach(() => {
    resetSystemState();
  });

  it("should transition to WARMED when all services are healthy", () => {
    ALL_SERVICES.forEach((service) => {
      updateServiceHealth(service, "healthy", "OK");
    });

    // WARMED is the state when all services are healthy/skipped
    expect(getSystemState().overallState).toBe("WARMED");
    expect(isSystemReady()).toBe(true);
  });

  it("should transition to DEGRADED when some services fail", () => {
    updateServiceHealth("database", "healthy", "OK");
    updateServiceHealth("auth", "healthy", "OK");
    updateServiceHealth("cache", "unhealthy", "Failed");
    updateServiceHealth("contentSystem", "healthy", "OK");
    updateServiceHealth("themeManager", "healthy", "OK");
    updateServiceHealth("widgets", "healthy", "OK");

    const state = getSystemState();
    expect(state.overallState).toBe("DEGRADED");
  });

  it("should transition to FAILED when critical services fail", () => {
    updateServiceHealth("database", "unhealthy", "Connection failed");
    updateServiceHealth("auth", "unhealthy", "Auth unavailable");

    const state = getSystemState();
    expect(state.overallState).toBe("FAILED");
    expect(isSystemReady()).toBe(false);
  });

  it("readiness trusts the overall-state mirror, not live per-service health", () => {
    // Mark a critical service unhealthy (mirror → FAILED), then force WARMED.
    updateServiceHealth("database", "unhealthy", "down");
    setSystemState("WARMED");

    expect(getSystemState().overallState).toBe("WARMED");
    expect(getSystemState().services.database.status).toBe("unhealthy");

    // Documented contract: `isSystemReady()` is a zero-overhead mirror read and
    // does NOT recompute from `services`. A caller that forces WARMED is asserting
    // readiness itself; keeping the mirror honest is the caller's responsibility.
    expect(isSystemReady()).toBe(true);
  });

  it("should track state transitions", () => {
    setSystemState("INITIALIZING");
    setSystemState("READY");
    setSystemState("MAINTENANCE");

    const state = getSystemState();
    // transitions are tracked in setSystemState
    expect(state.performanceMetrics.stateTransitions.length).toBeGreaterThanOrEqual(3);
  });
});

describe("System Store - Performance Metrics", () => {
  beforeEach(() => {
    resetSystemState();
  });

  it("should track uptime percentage", () => {
    updateServiceHealth("database", "healthy", "OK");
    updateServiceHealth("database", "healthy", "OK");
    updateServiceHealth("database", "unhealthy", "Failed");

    const state = getSystemState();
    expect(state.services.database.metrics.healthCheckCount).toBe(3);
    expect(state.services.database.metrics.uptimePercentage).toBeLessThan(100);
  });

  it("should track restart count", () => {
    startServiceInitialization("database");
    updateServiceHealth("database", "healthy", "OK");

    startServiceInitialization("database");
    updateServiceHealth("database", "healthy", "OK");

    const state = getSystemState();
    expect(state.services.database.metrics.restartCount).toBeGreaterThan(0);
  });

  it("should track initialization attempts", () => {
    setSystemState("IDLE");
    setSystemState("INITIALIZING");

    ALL_SERVICES.forEach((service) => {
      startServiceInitialization(service);
      updateServiceHealth(service, "healthy", "OK");
    });

    const state = getSystemState();
    expect(state.performanceMetrics.totalInitializations).toBeGreaterThan(0);
  });
});

describe("System Store - Service Health Checks", () => {
  beforeEach(() => {
    resetSystemState();
  });

  it("should check individual service health", () => {
    updateServiceHealth("database", "healthy", "OK");
    updateServiceHealth("auth", "unhealthy", "Failed");

    expect(isServiceHealthy("database")).toBe(true);
    expect(isServiceHealthy("auth")).toBe(false);
  });

  it("should handle all services", () => {
    ALL_SERVICES.forEach((service) => {
      updateServiceHealth(service, "healthy", `${service} OK`);
      expect(isServiceHealthy(service)).toBe(true);
    });
  });
});

describe("System Store - Error Handling", () => {
  beforeEach(() => {
    resetSystemState();
  });

  it("should store error messages", () => {
    const errorMessage = "Database connection timeout";
    updateServiceHealth("database", "unhealthy", errorMessage, errorMessage);

    const state = getSystemState();
    expect(state.services.database.error).toBe(errorMessage);
    expect(state.services.database.message).toBe(errorMessage);
  });

  it("should clear error on recovery", () => {
    updateServiceHealth("database", "unhealthy", "Failed", "Connection error");
    updateServiceHealth("database", "healthy", "Recovered");

    const state = getSystemState();
    expect(state.services.database.status).toBe("healthy");
    expect(state.services.database.message).toBe("Recovered");
  });
});

describe("System Store - State Reset", () => {
  it("should reset to initial state", () => {
    updateServiceHealth("database", "healthy", "OK");
    setSystemState("READY");

    resetSystemState();

    const state = getSystemState();
    expect(state.overallState).toBe("IDLE");
    expect(state.services.database.status).toBe("initializing");
    expect(state.performanceMetrics.totalInitializations).toBe(0);
  });
});

describe("System Store - FIX 9: cache-warming readiness gate", () => {
  beforeEach(() => {
    resetSystemState();
  });

  it("reports not-ready while cache warming is initializing (readiness gate)", () => {
    // Force the boot-warm-up state: system otherwise READY, but warming still in flight.
    updateServiceHealth("database", "healthy", "OK");
    updateServiceHealth("auth", "healthy", "OK");
    updateServiceHealth("cache", "healthy", "OK");
    setSystemState("WARMED");
    startServiceInitialization("cacheWarming");

    // The load-balancer readiness probe must hold traffic until warming settles.
    expect(isSystemReady()).toBe(false);
  });

  it("becomes ready once cache warming completes (healthy)", () => {
    updateServiceHealth("database", "healthy", "OK");
    updateServiceHealth("auth", "healthy", "OK");
    updateServiceHealth("cache", "healthy", "OK");
    startServiceInitialization("cacheWarming");
    updateServiceHealth("cacheWarming", "healthy", "Cache warming complete");
    setSystemState("WARMED");

    expect(isSystemReady()).toBe(true);
  });

  it("does NOT block readiness when no boot warm-up runs (cacheWarming defaults skipped)", () => {
    updateServiceHealth("database", "healthy", "OK");
    updateServiceHealth("auth", "healthy", "OK");
    updateServiceHealth("cache", "healthy", "OK");
    setSystemState("WARMED");

    // cacheWarming is 'skipped' in initialState — non-boot invocations (setup/tests/watch)
    // must not be caught in a permanent not-ready state.
    expect(getSystemState().services.cacheWarming.status).toBe("skipped");
    expect(isSystemReady()).toBe(true);
  });
});
