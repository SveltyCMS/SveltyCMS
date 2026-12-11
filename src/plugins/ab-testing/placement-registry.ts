/**
 * @file src/plugins/ab-testing/placement-registry.ts
 * @description In-memory active-placement registry for the A/B Testing plugin.
 *
 * The public render path pays nothing when no experiment is active: the
 * registry is a plain per-tenant map, and a placement with no entries resolves
 * in O(1) without touching the database. The registry is (re)built at boot and
 * invalidated when an experiment is saved or deleted.
 *
 * Features:
 * - Zero-cost idle lookup (empty map → immediate `[]`)
 * - Per-tenant isolation
 * - Deterministic rebuild from a loaded experiment list
 */

import type { AbExperiment } from "./assignment";

export interface PlacementEntry {
  placement: string;
  experiment: AbExperiment;
}

export class PlacementRegistry {
  /** tenant → placement → active experiments */
  private readonly byTenant = new Map<string, Map<string, AbExperiment[]>>();
  /** tenant → experimentId → placements declared by that experiment */
  private readonly placementsById = new Map<string, Map<string, Set<string>>>();
  private entryCount = 0;

  /** Replace a tenant's placements. Empty input clears the tenant. */
  load(tenantId: string, entries: readonly PlacementEntry[]): void {
    this.clearTenant(tenantId);
    if (entries.length === 0) return;
    const byPlacement = new Map<string, AbExperiment[]>();
    const byExperiment = new Map<string, Set<string>>();
    for (const { placement, experiment } of entries) {
      if (!placement) continue;
      const list = byPlacement.get(placement);
      if (list) list.push(experiment);
      else byPlacement.set(placement, [experiment]);

      const placements = byExperiment.get(experiment.id);
      if (placements) placements.add(placement);
      else byExperiment.set(experiment.id, new Set([placement]));
      this.entryCount++;
    }
    this.byTenant.set(tenantId, byPlacement);
    this.placementsById.set(tenantId, byExperiment);
  }

  /** Active experiments for one placement (ordered as loaded). */
  get(tenantId: string, placement: string): readonly AbExperiment[] {
    const byPlacement = this.byTenant.get(tenantId);
    if (!byPlacement) return EMPTY;
    return byPlacement.get(placement) ?? EMPTY;
  }

  /** Unique active experiments for a tenant, deduplicated across placements. */
  experiments(tenantId: string): readonly AbExperiment[] {
    const byPlacement = this.byTenant.get(tenantId);
    if (!byPlacement) return EMPTY;
    const seen = new Map<string, AbExperiment>();
    for (const list of byPlacement.values()) {
      for (const experiment of list) {
        if (!seen.has(experiment.id)) seen.set(experiment.id, experiment);
      }
    }
    return [...seen.values()];
  }

  /** True when no tenant has any active placement (the global idle fast-out). */
  isEmpty(): boolean {
    return this.entryCount === 0;
  }

  /** Invalidate one experiment's placements, or the whole tenant. */
  invalidateExperiment(tenantId: string, experimentId: string): void {
    const byExperiment = this.placementsById.get(tenantId);
    const placements = byExperiment?.get(experimentId);
    if (!placements) return;
    const byPlacement = this.byTenant.get(tenantId);
    if (byPlacement) {
      for (const placement of placements) {
        const list = byPlacement.get(placement);
        if (!list) continue;
        const next = list.filter((experiment) => experiment.id !== experimentId);
        if (next.length === 0) byPlacement.delete(placement);
        else byPlacement.set(placement, next);
        this.entryCount -= list.length - next.length;
      }
    }
    byExperiment?.delete(experimentId);
  }

  /** Invalidate a tenant (or everything when `tenantId` is omitted). */
  invalidate(tenantId?: string): void {
    if (tenantId === undefined) {
      this.byTenant.clear();
      this.placementsById.clear();
      this.entryCount = 0;
      return;
    }
    this.clearTenant(tenantId);
  }

  private clearTenant(tenantId: string): void {
    const byPlacement = this.byTenant.get(tenantId);
    if (byPlacement) {
      for (const list of byPlacement.values()) this.entryCount -= list.length;
    }
    this.byTenant.delete(tenantId);
    this.placementsById.delete(tenantId);
  }
}

const EMPTY: readonly AbExperiment[] = Object.freeze([]);
