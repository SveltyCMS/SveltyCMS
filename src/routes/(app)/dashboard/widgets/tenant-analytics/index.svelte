<!--
@file src/routes/(app)/dashboard/widgets/tenant-analytics/index.svelte
@component
**Per-Tenant Analytics Widget — Usage stats scoped to the current tenant**

### Props
- `label` (string): Widget label (default: 'Tenant Analytics')
- `size` (WidgetSize): Controls layout — h:1 compact summary, h:2+ rich breakdown

### Features:
- Total storage used (media files) with formatted display
- Active user count and media asset count
- Number of collections and total content entries
- Recent request activity (last 24h from audit logs)
- Quota-progress bar for storage utilization
-->
<script lang="ts" module>
	export const widgetMeta = {
		name: 'Tenant Analytics',
		icon: 'mdi:chart-bar',
		description: 'Per-tenant usage statistics — storage, users, collections, and activity',
		defaultSize: { w: 2, h: 2 }
	};
</script>

<script lang="ts">
	import type { WidgetSize } from '@src/content/types';
	import BaseWidget from '../../base-widget.svelte';
	import {
		widget_tenant_24h_req,
		widget_tenant_activity,
		widget_tenant_collections,
		widget_tenant_data_appear,
		widget_tenant_entries,
		widget_tenant_files_count,
		widget_tenant_last_24h,
		widget_tenant_no_analytics,
		widget_tenant_org_scoped,
		widget_tenant_quota,
		widget_tenant_quota_aria,
		widget_tenant_requests,
		widget_tenant_storage,
		widget_tenant_storage_lower,
		widget_tenant_updated,
		widget_tenant_users,
		widget_tenant_users_lower
	} from '@src/paraglide/messages';
	import { formatTime, formatNumber } from '@utils/format-date';

	interface TenantAnalytics {
		storage: {
			bytes: number;
			formatted: string;
		};
		users: {
			total: number;
		};
		media: {
			total: number;
		};
		collections: number;
		contentEntries: number;
		recentRequests: {
			last24h: number;
		};
		timestamp: string;
	}

	const {
		label = 'Tenant Analytics',
		theme = 'light' as 'light' | 'dark',
		icon = 'mdi:chart-bar',
		widgetId = undefined as string | undefined,
		size = { w: 2, h: 2 } as WidgetSize,
		onSizeChange = ((_newSize: WidgetSize) => {}) as (newSize: WidgetSize) => void,
		onRemove = (() => {}) as () => void
	} = $props();

	const isCompact = $derived(size.h === 1);

	function statValue(val: number | undefined | null, suffix = ''): string {
		if (val == null) return '—';
		return formatNumber(val) + suffix;
	}

	function formatTimestamp(iso: string): string {
		if (!iso) return '';
		return formatTime(iso, { hour: '2-digit', minute: '2-digit' });
	}

	// Quota — assume 1GB default max for display purposes
	const QUOTA_BYTES = 1_073_741_824; // 1 GB
	const quotaPercentage = $derived.by(() => {
		if (!data?.storage?.bytes) return 0;
		return Math.min(100, (data.storage.bytes / QUOTA_BYTES) * 100);
	});

	function quotaColorClass(pct: number): string {
		if (pct >= 90) return 'bg-error-500';
		if (pct >= 70) return 'bg-warning-500';
		return 'bg-success-500';
	}

	let data: TenantAnalytics | null = $state(null);

	function handleDataLoaded(newData: any) {
		data = (newData as TenantAnalytics) ?? null;
	}
</script>

<BaseWidget
	{label}
	{theme}
	endpoint="/api/dashboard/tenant-analytics"
	pollInterval={60000}
	{icon}
	{widgetId}
	{size}
	{onSizeChange}
	onCloseRequest={onRemove}
	onDataLoaded={handleDataLoaded}
>
	{#snippet children({ data: rawData })}
		{const analytics = $derived((rawData as TenantAnalytics) ?? data)}

		{#if !analytics}
			<div class="flex h-full flex-col items-center justify-center text-center">
				<iconify-icon icon="mdi:chart-bar" class="mb-3 text-4xl opacity-20"></iconify-icon>
				<div class="text-sm font-medium text-(--admin-text-muted)">
					{widget_tenant_no_analytics()}
				</div>
				<div class="mt-1 text-xs text-(--admin-text-muted)">{widget_tenant_data_appear()}</div>
			</div>
		{:else if isCompact}
			<!-- ===== Compact (h:1) ===== -->
			<div class="flex h-full items-center justify-between gap-3 px-1">
				<div class="min-w-0">
					<div class="text-lg font-bold tabular-nums text-(--admin-text-body)">
						{statValue(analytics.users.total)}
					</div>
					<div class="text-xs text-(--admin-text-muted)">{widget_tenant_users_lower()}</div>
				</div>
				<div class="shrink-0 text-center">
					<div class="text-lg font-bold tabular-nums text-(--admin-text-body)">
						{analytics.storage?.formatted ?? '0 B'}
					</div>
					<div class="text-xs text-(--admin-text-muted)">{widget_tenant_storage_lower()}</div>
				</div>
				<div class="shrink-0 text-end">
					<div class="text-lg font-bold tabular-nums text-(--admin-text-body)">
						{statValue(analytics.recentRequests?.last24h)}
					</div>
					<div class="text-xs text-(--admin-text-muted)">{widget_tenant_24h_req()}</div>
				</div>
			</div>
		{:else}
			<!-- ===== Rich (h:2+) ===== -->
			<div class="flex h-full flex-col gap-3">
				<!-- Top stat cards -->
				<div class="grid grid-cols-3 gap-2">
					<div class="rounded-2xl bg-surface-500/10 px-3 py-2.5 dark:bg-surface-800/60">
						<div
							class="text-[11px] font-semibold uppercase tracking-wide text-(--admin-text-muted)"
						>
							{widget_tenant_users()}
						</div>
						<div class="mt-1 text-xl font-bold tabular-nums text-(--admin-text-body)">
							{statValue(analytics.users.total)}
						</div>
					</div>
					<div class="rounded-2xl bg-surface-500/10 px-3 py-2.5 dark:bg-surface-800/60">
						<div
							class="text-[11px] font-semibold uppercase tracking-wide text-(--admin-text-muted)"
						>
							{widget_tenant_collections()}
						</div>
						<div class="mt-1 text-xl font-bold tabular-nums text-(--admin-text-body)">
							{statValue(analytics.collections)}
						</div>
					</div>
					<div class="rounded-2xl bg-surface-500/10 px-3 py-2.5 dark:bg-surface-800/60">
						<div
							class="text-[11px] font-semibold uppercase tracking-wide text-(--admin-text-muted)"
						>
							{widget_tenant_entries()}
						</div>
						<div class="mt-1 text-xl font-bold tabular-nums text-(--admin-text-body)">
							{statValue(analytics.contentEntries)}
						</div>
					</div>
				</div>

				<!-- Storage + Activity row -->
				<div class="grid grid-cols-2 gap-2 flex-1">
					<!-- Storage Card -->
					<div
						class="rounded-2xl bg-surface-500/10 px-3 py-2.5 dark:bg-surface-800/60 flex flex-col justify-between"
					>
						<div>
							<div
								class="text-[11px] font-semibold uppercase tracking-wide text-(--admin-text-muted)"
							>
								{widget_tenant_storage()}
							</div>
							<div class="mt-1 text-lg font-bold tabular-nums text-(--admin-text-body)">
								{analytics.storage?.formatted ?? '0 B'}
							</div>
							<div class="text-xs text-(--admin-text-muted)">
								{widget_tenant_files_count({ count: statValue(analytics.media.total) })}
							</div>
						</div>
						<!-- Mini quota bar -->
						<div class="mt-2">
							<div
								class="flex items-center justify-between text-[10px] text-(--admin-text-muted) mb-1"
							>
								<span>{widget_tenant_quota()}</span>
								<span>{quotaPercentage.toFixed(0)}%</span>
							</div>
							<div
								class="h-1.5 overflow-hidden rounded-full bg-(--admin-bg-chip)"
								role="progressbar"
								aria-valuenow={quotaPercentage}
								aria-valuemin={0}
								aria-valuemax={100}
								aria-label={widget_tenant_quota_aria()}
							>
								<div
									class="h-full transition-all duration-300 {quotaColorClass(quotaPercentage)}"
									style="width: {quotaPercentage}%"
								></div>
							</div>
						</div>
					</div>

					<!-- Activity Card -->
					<div
						class="rounded-2xl bg-surface-500/10 px-3 py-2.5 dark:bg-surface-800/60 flex flex-col justify-between"
					>
						<div>
							<div
								class="text-[11px] font-semibold uppercase tracking-wide text-(--admin-text-muted)"
							>
								{widget_tenant_activity()}
							</div>
							<div class="mt-2 flex items-baseline gap-1">
								<span class="text-3xl font-bold tabular-nums text-(--admin-text-body)">
									{statValue(analytics.recentRequests?.last24h)}
								</span>
								<span class="text-xs text-(--admin-text-muted)">{widget_tenant_requests()}</span>
							</div>
							<div class="text-xs text-(--admin-text-muted)">{widget_tenant_last_24h()}</div>
						</div>
						<div class="mt-1 text-[10px] text-(--admin-text-muted)">
							{widget_tenant_updated({ time: formatTimestamp(analytics.timestamp) })}
						</div>
					</div>
				</div>

				<!-- Summary row -->
				<div
					class="flex items-center gap-2 rounded-xl border border-surface-500/30 px-3 py-2 text-xs dark:border-surface-500/40"
				>
					<iconify-icon icon="mdi:information-outline" class="shrink-0 text-(--admin-text-muted)"
					></iconify-icon>
					<span class="text-(--admin-text-muted)">
						{widget_tenant_org_scoped()}
					</span>
				</div>
			</div>
		{/if}
	{/snippet}
</BaseWidget>

<style>
	.scrollbar-none {
		scrollbar-width: none;
	}
	.scrollbar-none::-webkit-scrollbar {
		display: none;
	}
</style>
