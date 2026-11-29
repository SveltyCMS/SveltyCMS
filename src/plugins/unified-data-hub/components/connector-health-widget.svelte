<!--
  @file src/plugins/unified-data-hub/components/connector-health-widget.svelte
  @component Dashboard widget showing federated connector health summary.
-->
<script lang="ts">
	import AdminCard from '@components/admin-card.svelte';
	import Badge from '@components/ui/badge.svelte';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { createAsyncResource } from '@utils/async-resource.svelte';

	interface ConnectorSummary {
		id: string;
		name: string;
		health: string;
		type: string;
	}

	interface HealthSummaryPayload {
		connectorCount: number;
		virtualCollectionCount: number;
		connectors: ConnectorSummary[];
	}

	const healthResource = createAsyncResource(
		() => 'getHealthSummary',
		async (action, signal): Promise<HealthSummaryPayload | null> => {
			const res = await fetch(`/api/plugins/unified-data-hub?action=${action}`, {
				method: 'POST',
				credentials: 'include',
				headers: { ...clientJsonHeaders(), 'x-plugin-action': action },
				body: JSON.stringify({}),
				signal
			});
			return res.ok ? ((await res.json()) as HealthSummaryPayload) : null;
		}
	);

	const summary = $derived(healthResource.data ?? null);
	const loading = $derived(healthResource.loading && summary === null);

	function healthVariant(h: string): 'success' | 'warning' | 'error' | 'surface' {
		if (h === 'ok') return 'success';
		if (h === 'degraded') return 'warning';
		if (h === 'down') return 'error';
		return 'surface';
	}
</script>

<AdminCard>
	<div class="mb-3 flex items-center gap-2">
		<iconify-icon icon="mdi:database-sync" width="20" class="text-primary-500"></iconify-icon>
		<h3 class="text-sm font-semibold text-surface-600 dark:text-surface-100">Unified Data Hub</h3>
	</div>
	{#if loading}
		<p class="text-sm text-surface-500">Loading connector health…</p>
	{:else if !summary}
		<p class="text-sm text-surface-500">Enable Unified Data Hub to view connectors.</p>
	{:else}
		<div class="flex flex-wrap gap-3 text-sm">
			<span>{summary.connectorCount} connectors</span>
			<span>{summary.virtualCollectionCount} virtual collections</span>
		</div>
		<ul class="mt-3 space-y-2">
			{#each summary.connectors as c (c.id)}
				<li class="flex items-center justify-between gap-2">
					<span class="truncate font-medium">{c.name}</span>
					<Badge variant={healthVariant(c.health)}>{c.health}</Badge>
				</li>
			{:else}
				<li class="text-sm text-surface-500">No connectors configured yet.</li>
			{/each}
		</ul>
	{/if}
</AdminCard>
