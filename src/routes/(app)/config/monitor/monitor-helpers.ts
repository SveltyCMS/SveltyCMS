/**
 * @file src/routes/(app)/config/monitor/monitor-helpers.ts
 * @description Pure, SSR-safe presentation helpers for the System Monitor dashboard.
 *
 * ### Features:
 * - Typed loader payload contracts shared by `+page.server.ts` and `+page.svelte`
 * - Attention-first service ordering and health summary (healthy / skipped / attention)
 * - Badge and status-dot token mapping for service health, overall state, and threat levels
 * - Honest metric formatting (`N/A` for empty windows) and clamped webhook ratios
 */

/** Service health values emitted by the system state store (`ServiceHealth`). */
export type MonitorServiceStatus =
  | "healthy"
  | "unhealthy"
  | "initializing"
  | "skipped"
  | "maintenance";

export interface MonitorService {
  name: string;
  status: string;
  message: string;
  lastChecked: number | null;
  initDuration: number | null;
  failures: number;
}

export interface MonitorSecurityIncident {
  id: string;
  clientIp: string;
  threatLevel: string;
  timestamp: number;
  indicatorCount: number;
  responseActions: string[];
}

export interface MonitorSecurityStats {
  activeIncidents: number;
  totalIncidentsLast24h: number;
  blockedIpsCount: number;
  recentIncidents: MonitorSecurityIncident[];
}

export interface MonitorWebhookStats {
  total: number;
  active: number;
  failures: number;
}

export interface MonitorQueueStats {
  pending: number;
  running: number;
  active: number;
  failed: number;
}

export interface MonitorRequestStats {
  total: number;
  errors: number;
  errorRate: number;
  avgResponseTime: number;
}

export interface MonitorSystemStats {
  uptime: number;
  requests: MonitorRequestStats;
}

export interface MonitorSystemState {
  overallState: string;
  services: MonitorService[];
}

export interface MonitorHealthSummary {
  total: number;
  healthy: number;
  skipped: number;
  attention: number;
}

export type MonitorBadgeVariant = "primary" | "error" | "warning" | "surface";

export interface MonitorBadgeProps {
  variant?: MonitorBadgeVariant;
  preset?: "tonal";
  color?: "primary" | "warning" | "surface";
}

/**
 * `skipped` is an informational boot state (e.g. cache warming opted out), not a
 * fault. Anything else that is not `healthy` needs an administrator's eyes.
 */
export function isAttentionStatus(status: string): boolean {
  return status !== "healthy" && status !== "skipped";
}

/** Orders non-healthy services first so failures never hide below the fold. */
export function sortMonitorServices<T extends { status: string }>(services: readonly T[]): T[] {
  const priority = (status: string): number => {
    switch (status) {
      case "unhealthy":
        return 0;
      case "maintenance":
        return 1;
      case "initializing":
        return 2;
      case "healthy":
        return 3;
      case "skipped":
        return 4;
      default:
        return 2;
    }
  };

  return services
    .map((service, index) => ({ service, index, rank: priority(service.status) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.service);
}

export function summarizeMonitorServices(
  services: readonly { status: string }[],
): MonitorHealthSummary {
  let healthy = 0;
  let skipped = 0;
  for (const service of services) {
    if (service.status === "healthy") healthy++;
    else if (service.status === "skipped") skipped++;
  }
  const total = services.length;
  return { total, healthy, skipped, attention: total - healthy - skipped };
}

/** Latest `lastChecked` timestamp across services, or null when none report one. */
export function getLatestServiceCheck(
  services: readonly { lastChecked?: number | null }[],
): number | null {
  let latest: number | null = null;
  for (const service of services) {
    const value = service.lastChecked;
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      (latest === null || value > latest)
    ) {
      latest = value;
    }
  }
  return latest;
}

/**
 * Stable signature of the current attention set. The page remembers the value
 * the user dismissed so a *new* problem re-opens the Service Health panel.
 */
export function getAttentionSignature(
  services: readonly { name: string; status: string }[],
): string {
  return services
    .filter((service) => isAttentionStatus(service.status))
    .map((service) => `${service.name}:${service.status}`)
    .sort()
    .join("|");
}

export function getServiceStatusBadge(status: string): MonitorBadgeProps {
  switch (status) {
    case "healthy":
      return { variant: "primary" };
    case "unhealthy":
      return { variant: "error" };
    case "initializing":
      return { preset: "tonal", color: "primary" };
    case "maintenance":
      return { preset: "tonal", color: "warning" };
    default:
      return { preset: "tonal", color: "surface" };
  }
}

/** Token-ramp dot colour for the compact per-service health strip. */
export function getServiceStatusDotClass(status: string): string {
  switch (status) {
    case "healthy":
      return "bg-success-500";
    case "unhealthy":
      return "bg-error-500";
    case "initializing":
      return "bg-tertiary-500";
    case "maintenance":
      return "bg-warning-500";
    default:
      return "bg-surface-500/40";
  }
}

export function getOverallStateBadgeVariant(state: string): "success" | "warning" | "error" {
  if (state === "READY" || state === "WARMED") return "success";
  if (state === "FAILED") return "error";
  return "warning";
}

export function getThreatBadgeProps(level: string): MonitorBadgeProps {
  if (level === "critical" || level === "high") return { variant: "error" };
  if (level === "medium") return { variant: "warning" };
  return { preset: "tonal", color: "surface" };
}

/** Active-hook ratio clamped to 0–100; `0` when no hooks are configured. */
export function getWebhookActivePercent(
  webhooks: Pick<MonitorWebhookStats, "total" | "active">,
): number {
  if (webhooks.total <= 0) return 0;
  const percent = Math.round((webhooks.active / webhooks.total) * 100);
  return Math.max(0, Math.min(100, percent));
}

/** Request metrics cover the rolling 60-minute window, so empty windows report `N/A`. */
export function formatErrorRate(
  requests: Pick<MonitorRequestStats, "total" | "errorRate">,
): string {
  if (requests.total <= 0) return "N/A";
  return `${requests.errorRate.toFixed(1)}%`;
}

export function formatAvgResponseTime(
  requests: Pick<MonitorRequestStats, "total" | "avgResponseTime">,
): string {
  if (requests.total <= 0) return "N/A";
  return `${Math.round(requests.avgResponseTime)}ms`;
}
