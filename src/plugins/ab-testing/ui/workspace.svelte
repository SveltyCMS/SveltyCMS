<!--
  @file src/plugins/ab-testing/ui/workspace.svelte
  @component
  **A/B Testing admin workspace (plugin_workspace overlay).**
  Lists experiments, shows the always-valid report, and runs the guardrail check
  that can auto-pause a variant. Every request goes through the authenticated API.

  ### Features:
  - Experiment selector with status and goal
  - Per-variant visitors, conversions, lift and significance from the results route
  - Sample-ratio-mismatch alert
  - Guardrail form (control/variant errors, requests, p95) that may pause
  - Pause / activate the selected experiment
-->
<script lang="ts">
	import { pluginWorkspace } from '@stores/plugin-workspace.svelte';
	import { toast } from '@src/stores/toast.svelte';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { formatNumber } from '@utils/format-date';
	import AdminCard from '@components/admin-card.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';

	const COLLECTION = 'plugin_ab-testing_experiments';

	interface ExperimentRow {
		_id: string;
		name?: string;
		status?: string;
		goal?: string;
	}

	interface Sample {
		id: string;
		weight: number;
		visitors: number;
		convertedVisitors: number;
	}

	interface Comparison {
		id: string;
		difference: number | null;
		relativeLift: number | null;
		significant: boolean;
	}

	interface Report {
		control: string;
		alpha: number;
		comparisons: Comparison[];
		srmPValue: number | null;
		srmAlert: boolean;
	}

	interface Arm {
		errors: number;
		requests: number;
		p95Ms: number;
	}

	let experiments = $state<ExperimentRow[]>([]);
	let selectedId = $state('');
	let samples = $state<Sample[]>([]);
	let report = $state<Report | null>(null);
	let busy = $state(false);
	let loadedOnce = false;

	const control = $state<Arm>({ errors: 0, requests: 0, p95Ms: 0 });
	const variant = $state<Arm>({ errors: 0, requests: 0, p95Ms: 0 });

	const active = $derived(pluginWorkspace.activePluginId === 'ab-testing');
	const selected = $derived(
		experiments.find((experiment) => experiment._id === selectedId) ?? null
	);

	function compareFor(id: string): Comparison | undefined {
		return report?.comparisons.find((entry) => entry.id === id);
	}

	function pct(value: number | null): string {
		return value === null ? '—' : `${(value * 100).toFixed(2)}%`;
	}

	async function loadExperiments(): Promise<void> {
		try {
			const res = await fetch(`/api/collections/${COLLECTION}?limit=100&sort=-updatedAt`, {
				headers: { Accept: 'application/json' }
			});
			const body = await res.json();
			experiments = Array.isArray(body?.data) ? (body.data as ExperimentRow[]) : [];
			if (!selectedId && experiments.length > 0) selectedId = experiments[0]._id;
		} catch {
			toast.error('Could not load experiments');
		}
	}

	async function loadResults(id: string): Promise<void> {
		if (!id) {
			samples = [];
			report = null;
			return;
		}
		try {
			const res = await fetch(
				`/api/plugins/ab-testing/results?experimentId=${encodeURIComponent(id)}`
			);
			const body = await res.json();
			if (body?.success) {
				samples = Array.isArray(body.samples) ? (body.samples as Sample[]) : [];
				report = (body.report as Report | null) ?? null;
			} else {
				samples = [];
				report = null;
			}
		} catch {
			samples = [];
			report = null;
		}
	}

	async function setStatus(status: 'active' | 'paused'): Promise<void> {
		if (!selected) return;
		busy = true;
		try {
			const res = await fetch(`/api/collections/${COLLECTION}/${selected._id}`, {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ status })
			});
			if (!res.ok) {
				toast.error('Could not update the experiment');
				return;
			}
			toast.success(status === 'paused' ? 'Experiment paused' : 'Experiment active');
			await loadExperiments();
		} catch {
			toast.error('Could not update the experiment');
		} finally {
			busy = false;
		}
	}

	async function runGuardrail(): Promise<void> {
		if (!selected) return;
		busy = true;
		try {
			const res = await fetch('/api/plugins/ab-testing/guardrail', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ experimentId: selected._id, control, variant })
			});
			const body = await res.json();
			if (!res.ok || !body?.success) {
				toast.error(body?.message ?? 'Guardrail check failed');
				return;
			}
			if (body.paused) {
				toast.warning('Guardrail breached — experiment paused');
				await loadExperiments();
			} else {
				toast.success('No guardrail breached');
			}
		} catch {
			toast.error('Guardrail check failed');
		} finally {
			busy = false;
		}
	}

	$effect(() => {
		const isActive = pluginWorkspace.activePluginId === 'ab-testing';
		if (!isActive) {
			loadedOnce = false;
			return;
		}
		if (loadedOnce) return;
		loadedOnce = true;
		void loadExperiments();
	});

	$effect(() => {
		if (selectedId) void loadResults(selectedId);
	});
</script>

{#if active}
	<AdminPageShell title="A/B Testing" titleBorderless={false}>
		{#snippet actions()}
			<Button variant="ghost" onclick={() => pluginWorkspace.close()}>Close</Button>
		{/snippet}

		<div class="mx-auto w-full max-w-4xl space-y-4">
			<AdminCard class="p-4 sm:p-6">
				{#if experiments.length === 0}
					<p class="py-8 text-center text-sm text-(--admin-text-muted)">
						No experiments yet. Create one in the A/B Experiments collection.
					</p>
				{:else}
					<div class="mb-4 flex flex-wrap gap-2" aria-label="Experiments">
						{#each experiments as experiment (experiment._id)}
							<button
								type="button"
								aria-pressed={experiment._id === selectedId}
								class="rounded border px-3 py-1.5 text-sm {experiment._id === selectedId
									? 'border-tertiary-500 bg-primary-500/10 font-medium'
									: 'border-(--admin-border-default)'}"
								onclick={() => (selectedId = experiment._id)}
							>
								{experiment.name ?? experiment._id}
								<span class="ms-2 text-xs text-(--admin-text-muted)">
									{experiment.status ?? 'draft'}
								</span>
							</button>
						{/each}
					</div>

					{#if selected}
						<div class="mb-4 flex flex-wrap items-center gap-2">
							<span class="text-sm text-(--admin-text-muted)">
								Goal: <strong>{selected.goal ?? '—'}</strong>
							</span>
							<Button
								variant="tertiary"
								size="sm"
								disabled={busy}
								onclick={() => setStatus('paused')}
							>
								Pause
							</Button>
							<Button
								variant="tertiary"
								size="sm"
								disabled={busy}
								onclick={() => setStatus('active')}
							>
								Activate
							</Button>
						</div>

						{#if report?.srmAlert}
							<p
								class="mb-3 rounded border border-warning-500/40 bg-warning-500/10 p-2 text-sm"
								role="alert"
							>
								Sample-ratio mismatch detected — assignment may not be balanced.
							</p>
						{/if}

						<div class="overflow-x-auto">
							<table class="w-full text-start text-sm">
								<thead>
									<tr class="text-xs uppercase tracking-wide text-(--admin-text-muted)">
										<th class="px-2 py-1 text-start">Variant</th>
										<th class="px-2 py-1 text-end">Weight</th>
										<th class="px-2 py-1 text-end">Visitors</th>
										<th class="px-2 py-1 text-end">Conversions</th>
										<th class="px-2 py-1 text-end">Conv. rate</th>
										<th class="px-2 py-1 text-end">Lift</th>
										<th class="px-2 py-1 text-end">Significant</th>
									</tr>
								</thead>
								<tbody>
									{#each samples as sample (sample.id)}
										{const comparison = $derived(compareFor(sample.id))}
										<tr class="border-t border-(--admin-border-default)">
											<td class="px-2 py-1">{sample.id}</td>
											<td class="px-2 py-1 text-end">{sample.weight}%</td>
											<td class="px-2 py-1 text-end">{formatNumber(sample.visitors)}</td>
											<td class="px-2 py-1 text-end">{formatNumber(sample.convertedVisitors)}</td>
											<td class="px-2 py-1 text-end">
												{pct(
													sample.visitors > 0 ? sample.convertedVisitors / sample.visitors : null
												)}
											</td>
											<td class="px-2 py-1 text-end">{pct(comparison?.relativeLift ?? null)}</td>
											<td class="px-2 py-1 text-end">{comparison?.significant ? 'Yes' : 'No'}</td>
										</tr>
									{/each}
								</tbody>
							</table>
						</div>

						<section class="mt-6" aria-label="Guardrail check">
							<h3 class="mb-2 text-sm font-semibold">Guardrail check</h3>
							<p class="mb-3 text-xs text-(--admin-text-muted)">
								Enter the measured control and variant metrics. A breach pauses the experiment.
							</p>
							<div class="grid gap-3 sm:grid-cols-2">
								<fieldset class="rounded border border-(--admin-border-default) p-3">
									<legend class="px-1 text-sm font-medium">Control</legend>
									<Input type="number" min={0} label="Errors" bind:value={control.errors} />
									<Input type="number" min={0} label="Requests" bind:value={control.requests} />
									<Input type="number" min={0} label="p95 (ms)" bind:value={control.p95Ms} />
								</fieldset>
								<fieldset class="rounded border border-(--admin-border-default) p-3">
									<legend class="px-1 text-sm font-medium">Variant</legend>
									<Input type="number" min={0} label="Errors" bind:value={variant.errors} />
									<Input type="number" min={0} label="Requests" bind:value={variant.requests} />
									<Input type="number" min={0} label="p95 (ms)" bind:value={variant.p95Ms} />
								</fieldset>
							</div>
							<div class="mt-3">
								<Button variant="primary" disabled={busy} onclick={runGuardrail}>
									Run guardrail check
								</Button>
							</div>
						</section>
					{/if}
				{/if}
			</AdminCard>
		</div>
	</AdminPageShell>
{/if}
