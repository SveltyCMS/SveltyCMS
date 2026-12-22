/**
 * @file src/utils/system-monitor.ts
 * @description Highly optimized hardware-aware system monitor.
 *
 * Uses process.cpuUsage() delta tracking for zero-blocking CPU measurement,
 * native node:os for memory/load sensing, and perf_hooks for event loop lag.
 * Drives hardware-aware rate limiting (documented in state-management.mdx).
 *
 * ### Features:
 * - Zero-blocking CPU via process.cpuUsage() delta
 * - 100% native node:os metrics (no child processes, zero external dependencies)
 * - Platform-aware memory: macOS reports process RSS share because `os.freemem()`
 *   excludes reclaimable (inactive/speculative/purgeable/compressed) pages and
 *   would otherwise read ~95 % used even on an idle Mac
 * - Reusable snapshot objects, low GC pressure
 * - Rolling historical buffer (60 samples, 5s intervals)
 * - getPressureMultiplier() — adaptive 0.8x–2.0x for rate limit cost adjustment
 * - shouldRejectMutations() — defensive gating when heap exceeds 90%
 * - Singleton, auto-started on first access
 */

import { monitorEventLoopDelay } from "node:perf_hooks";
import os from "node:os";
import v8 from "node:v8";
import { getHardwareProfile } from "@utils/hardware-profile";
import { sampleProcessCpuShare } from "@utils/cpu-sample";
import { logger } from "@utils/logger";

// ─── Types ────────────────────────────────────────────────────────────────

export interface SystemHealthSnapshot {
  timestamp: number;
  cpu: number; // overall CPU usage %
  memory: number; // memory usage %
  loadAvg: number; // 1-min load avg
  eventLoopLagMs: number; // p95 event loop lag in ms
  heapUsedPercent: number; // V8 heap usage %
  pressure: "idle" | "normal" | "elevated" | "critical";
}

export interface HistoricalPoint {
  timestamp: string; // ISO string
  usage: number; // CPU %
}

// ─── Constants ─────────────────────────────────────────────────────────────

const HISTORY_SIZE = 60;
const SAMPLE_INTERVAL_MS = 5000;

const PRESSURE_THRESHOLDS = {
  idleCpu: 30,
  idleMem: 50,
  elevatedCpu: 70,
  elevatedMem: 80,
  criticalCpu: 90,
  criticalMem: 92,
  criticalLag: 80,
  rejectHeap: 90,
};

// ─── State ────────────────────────────────────────────────────────────────

let _started = false;
let _interval: ReturnType<typeof setInterval> | null = null;
let _lastSnapshot: SystemHealthSnapshot | null = null;
const _history: HistoricalPoint[] = [];

let _lagHistogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
let _lastCpuTimes: { idle: number; total: number } | null = null;

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Calculates CPU usage over the interval window instantly without blocking */
function calculateCpuUsagePercentage(): number {
  try {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const cpu of cpus) {
      for (const t of Object.values(cpu.times)) {
        total += t;
      }
      idle += cpu.times.idle;
    }
    if (!_lastCpuTimes) {
      _lastCpuTimes = { idle, total };
      return Math.min(Math.round(sampleProcessCpuShare() * 100), 100);
    }
    const idleDelta = idle - _lastCpuTimes.idle;
    const totalDelta = total - _lastCpuTimes.total;
    _lastCpuTimes = { idle, total };
    if (totalDelta <= 0) return 0;
    const systemUsage = Math.max(
      0,
      Math.min(100, Math.round(((totalDelta - idleDelta) / totalDelta) * 100)),
    );
    return systemUsage;
  } catch {
    return Math.min(Math.round(sampleProcessCpuShare() * 100), 100);
  }
}

function getMemoryUsedPercent(): number {
  try {
    const total = os.totalmem();
    if (total <= 0) return 0;
    // macOS `freemem()` counts only truly free pages (no reclaimable cache), so
    // `total - free` reads ~95 % on an idle Mac and falsely trips the critical
    // pressure band. Use this process's RSS share as a conservative lower bound
    // instead; Linux/Windows keep the historical system-wide formula.
    if (os.platform() === "darwin") {
      const rss = process.memoryUsage().rss;
      return Math.min(100, Math.max(0, Math.round((rss / total) * 100)));
    }
    const free = os.freemem();
    return Math.min(100, Math.max(0, Math.round(((total - free) / total) * 100)));
  } catch {
    return 0;
  }
}

function getHeapUsedPercent(): number {
  const { heapUsed } = process.memoryUsage();
  const heapLimit = v8.getHeapStatistics().heap_size_limit;
  return Math.round((heapUsed / (heapLimit || 1)) * 100);
}

function getEventLoopLagMs(): number {
  if (!_lagHistogram) return 0;
  try {
    // Return p95 lag converted from nanoseconds to milliseconds
    return Math.round((_lagHistogram.percentile(95) / 1e6) * 100) / 100;
  } catch {
    return 0;
  }
}

function determinePressure(
  cpu: number,
  mem: number,
  lag: number,
): SystemHealthSnapshot["pressure"] {
  if (
    cpu > PRESSURE_THRESHOLDS.criticalCpu ||
    mem > PRESSURE_THRESHOLDS.criticalMem ||
    lag > PRESSURE_THRESHOLDS.criticalLag
  ) {
    return "critical";
  }
  if (cpu > PRESSURE_THRESHOLDS.elevatedCpu || mem > PRESSURE_THRESHOLDS.elevatedMem) {
    return "elevated";
  }
  if (cpu < PRESSURE_THRESHOLDS.idleCpu && mem < PRESSURE_THRESHOLDS.idleMem) {
    return "idle";
  }
  return "normal";
}

function collectSnapshot(): SystemHealthSnapshot {
  const memPercent = getMemoryUsedPercent();
  const loadAvg = os.loadavg()?.[0] ?? 0;
  const cpuPercent = calculateCpuUsagePercentage();
  const lag = getEventLoopLagMs();

  // Reset histogram windows between pollings to prevent lifetime-diluted metrics
  if (_lagHistogram) {
    _lagHistogram.reset();
  }

  const snapshot: SystemHealthSnapshot = {
    timestamp: Date.now(),
    cpu: cpuPercent,
    memory: memPercent,
    loadAvg,
    eventLoopLagMs: lag,
    heapUsedPercent: getHeapUsedPercent(),
    pressure: determinePressure(cpuPercent, memPercent, lag),
  };

  _lastSnapshot = snapshot;

  // Track historical data
  _history.push({
    timestamp: new Date(snapshot.timestamp).toISOString(),
    usage: snapshot.cpu,
  });

  if (_history.length > HISTORY_SIZE) {
    _history.shift();
  }

  return snapshot;
}

// ─── Public API ───────────────────────────────────────────────────────────

function startSystemMonitor(): void {
  if (_started) return;

  try {
    _lagHistogram = monitorEventLoopDelay({ resolution: 20 });
    _lagHistogram.enable();
  } catch (err) {
    logger.warn("[SystemMonitor] Event loop delay monitoring unavailable", err);
  }

  try {
    collectSnapshot();
  } catch (error) {
    logger.debug("[system-monitor] suppressed error", error);
  }

  _interval = setInterval(() => {
    try {
      collectSnapshot();
    } catch (error) {
      logger.debug("[system-monitor] suppressed error", error);
    }
  }, SAMPLE_INTERVAL_MS);
  const timer = _interval as unknown as { unref?: () => void };
  if (typeof timer?.unref === "function") {
    timer.unref();
  }

  _started = true;
  logger.info("[SystemMonitor] Hardware-aware monitoring active");
}

function stopSystemMonitor(): void {
  if (_interval) {
    clearInterval(_interval);
    _interval = null;
  }
  if (_lagHistogram) {
    try {
      _lagHistogram.disable();
    } catch {
      // best-effort cleanup
    }
    _lagHistogram = null;
  }
  _started = false;
}

export function getLatestSnapshot(): SystemHealthSnapshot | null {
  if (!_started) startSystemMonitor();
  return _lastSnapshot;
}

export function getCpuHistory(): HistoricalPoint[] {
  if (!_started) startSystemMonitor();
  return [..._history];
}

export function getCpuInfo(): { cores: number; model: string } {
  if (!_started) startSystemMonitor();
  // 🧠 HARDWARE-PROFILE source: sync + memoized, guarantees the dashboard widget
  // reports the SAME machine the tuning knobs were derived from.
  const hw = getHardwareProfile();
  return { cores: hw.cores, model: hw.model };
}

function getPressureMultiplier(): number {
  if (!_started || !_lastSnapshot) return 1.0;

  switch (_lastSnapshot.pressure) {
    case "idle":
      return 0.8;
    case "elevated":
      return 1.5;
    case "critical":
      return 2.0;
    default:
      return 1.0;
  }
}

function shouldRejectMutations(): boolean {
  if (!_started || !_lastSnapshot) return false;
  return _lastSnapshot.heapUsedPercent > PRESSURE_THRESHOLDS.rejectHeap;
}

function getPressureLevel(): SystemHealthSnapshot["pressure"] {
  return _lastSnapshot?.pressure ?? "normal";
}

export const systemMonitor = {
  getAdaptiveCostMultiplier: getPressureMultiplier,
  getPressureLevel,
  shouldRejectMutations,
  getLatestSnapshot,
  getCpuHistory,
  getCpuInfo,
  start: startSystemMonitor,
  stop: stopSystemMonitor,
};
