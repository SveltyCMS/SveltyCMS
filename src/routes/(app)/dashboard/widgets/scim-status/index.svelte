<!--
@file src/routes/(app)/dashboard/widgets/scim-status/index.svelte
@component
**Clean, modern SCIM Identity Synchronization status widget with compact and history tracking**
-->

<script lang="ts" module>
	export const widgetMeta = {
		name: 'Identity Sync',
		icon: 'mdi:cloud-sync',
		description: 'Monitor SCIM identity synchronization status',
		defaultSize: { w: 1, h: 2 }
	};
</script>

<script lang="ts">
	import Tooltip from '@components/ui/tooltip.svelte';
	import { getClientLicenseStatus } from '@utils/client-license-cache';
	import type { LicenseStatus } from '@utils/license-manager';

	let licenseStatus = $state<LicenseStatus | null>(null);

	$effect(() => {
		getClientLicenseStatus('dashboard', 'scim-status').then((status) => {
			licenseStatus = status;
		});
	});

	import type { WidgetSize } from '@src/content/types';
	import BaseWidget from '../../base-widget.svelte';
	import {
		widget_premium_extension,
		widget_premium_trial_expired,
		widget_premium_upgrade_license,
		widget_scim_active_users,
		widget_scim_all_healthy,
		widget_scim_connecting,
		widget_scim_last_sync,
		widget_scim_provider,
		widget_scim_some_degraded,
		widget_scim_stats_aria,
		widget_scim_sync_status,
		widget_scim_synced_today,
		widget_scim_today
	} from '@src/paraglide/messages';

	interface ScimMetrics {
		status: 'healthy' | 'degraded' | 'error';
		activeUsers: number;
		lastSync: string;
		syncedToday: number;
		provider: string;
		endpointsHealthy: boolean;
		lastError?: string;
	}

	const {
		label = 'Identity Sync',
		theme = 'light',
		icon = 'mdi:cloud-sync',
		widgetId = undefined,
		size = { w: 1, h: 2 } as WidgetSize,
		onSizeChange = (_newSize: WidgetSize) => {},
		onRemove = () => {}
	}: {
		label?: string;
		theme?: 'light' | 'dark';
		icon?: string;
		widgetId?: string;
		size?: WidgetSize;
		onSizeChange?: (newSize: WidgetSize) => void;
		onRemove?: () => void;
	} = $props();

	// Client-side local history of users synced for sparkline
	let syncHistory = $state<number[]>([]);
	const HISTORY_MAX_POINTS = 15;

	function updateSyncHistory(newData: any) {
		const scim = newData as ScimMetrics | null;
		if (!scim) return;

		syncHistory.push(scim.syncedToday);
		if (syncHistory.length > HISTORY_MAX_POINTS) {
			syncHistory.shift();
		}
	}
</script>

{#if licenseStatus && !licenseStatus.active && !licenseStatus.hasLicense}
	<BaseWidget {label} {theme} {icon} {widgetId} {size} {onSizeChange} onCloseRequest={onRemove}>
		<div
			class="flex h-full flex-col items-center justify-center text-center px-4 bg-surface-500/10 dark:bg-surface-800/50 rounded-lg"
		>
			<iconify-icon icon="mdi:lock-outline" class="text-4xl text-warning-500 mb-2"></iconify-icon>
			<h3 class="text-sm font-semibold text-(--admin-text-muted)">
				{widget_premium_extension()}
			</h3>
			<p class="text-xs text-(--admin-text-muted) mt-1 mb-3">{widget_premium_trial_expired()}</p>
			<a
				href="https://marketplace.sveltycms.com"
				target="_blank"
				rel="noopener noreferrer"
				class="text-xs font-medium text-primary-600 hover:text-primary-600 dark:text-primary-500"
			>
				{widget_premium_upgrade_license()}
			</a>
		</div>
	</BaseWidget>
{:else}
	<BaseWidget
		{label}
		{theme}
		endpoint="/api/dashboard/scim"
		pollInterval={15000}
		{icon}
		{widgetId}
		{size}
		{onSizeChange}
		onCloseRequest={onRemove}
		onDataLoaded={updateSyncHistory}
	>
		{#snippet children({ data })}
			{const scim = $derived(data as ScimMetrics | null)}

			{#if !scim}
				<div class="flex h-full items-center justify-center">
					<div class="flex flex-col items-center gap-3 text-(--admin-text-muted)">
						<div
							class="h-8 w-8 animate-spin rounded-full border-2 border-tertiary-500 border-t-transparent"
						></div>
						<p class="text-sm">{widget_scim_connecting()}</p>
					</div>
				</div>
			{:else}
				{const points = $derived(
					syncHistory.map((val: number, i: number) => ({
						x: (i / Math.max(1, syncHistory.length - 1)) * 80,
						y: 18 - (Math.min(50, val) / 50) * 14 - 2 // Normalized trend height
					}))
				)}
				{const linePath = $derived(
					points
						.map(
							(p: { x: number; y: number }, i: number) =>
								`${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`
						)
						.join(' ')
				)}

				<div
					class="flex h-full flex-col justify-between"
					role="region"
					aria-label={widget_scim_stats_aria()}
				>
					{#if size.h === 1}
						<!-- Compact single-row layout -->
						<div class="flex items-center justify-between text-xs px-1 w-full h-full min-h-9">
							<div class="flex items-center gap-2">
								<div class="relative flex h-2.5 w-2.5">
									<span
										class="absolute inline-flex h-full w-full rounded-full opacity-75 animate-ping {scim.status ===
										'healthy'
											? 'bg-success-400'
											: scim.status === 'degraded'
												? 'bg-warning-400'
												: 'bg-error-400'}"
									></span>
									<span
										class="relative inline-flex rounded-full h-2.5 w-2.5 {scim.status === 'healthy'
											? 'bg-success-500'
											: scim.status === 'degraded'
												? 'bg-warning-500'
												: 'bg-error-500'}"
									></span>
								</div>
								<span
									class="font-bold tabular-nums text-sm capitalize {scim.status === 'healthy'
										? 'text-success-600 dark:text-success-400'
										: scim.status === 'degraded'
											? 'text-warning-600 dark:text-warning-400'
											: 'text-error-500'}"
								>
									{scim.status}
								</span>
							</div>
							<div class="flex items-center gap-2 text-end">
								<span class="font-semibold text-(--admin-text-body) tabular-nums">
									{scim.activeUsers}
									{widget_scim_active_users()}
								</span>
								{#if scim.syncedToday > 0}
									<span class="text-(--admin-text-muted) dark:text-(--admin-text-muted)">
										{widget_scim_today({ count: scim.syncedToday })}
									</span>
								{/if}
							</div>
						</div>
					{:else}
						<!-- Status Header -->
						<div class="flex items-center gap-2.5">
							<div class="relative">
								<div
									class="h-3.5 w-3.5 rounded-full {scim.status === 'healthy'
										? 'bg-success-500'
										: scim.status === 'degraded'
											? 'bg-warning-500'
											: 'bg-error-500'}"
								></div>
								<div
									class="absolute inset-0 h-3.5 w-3.5 rounded-full {scim.status === 'healthy'
										? 'bg-success-500'
										: scim.status === 'degraded'
											? 'bg-warning-500'
											: 'bg-error-500'} animate-ping opacity-75"
								></div>
							</div>
							<div>
								<div
									class="text-lg font-bold capitalize leading-tight {scim.status === 'healthy'
										? 'text-success-600 dark:text-success-400'
										: scim.status === 'degraded'
											? 'text-warning-600 dark:text-warning-400'
											: 'text-error-600'}"
								>
									{scim.status}
								</div>
								<div class="text-[11px] text-(--admin-text-muted)">
									{widget_scim_sync_status()}
								</div>
							</div>
						</div>

						<!-- Main Stats -->
						<div class="my-2 grid grid-cols-2 gap-2.5">
							<div
								class="rounded-xl bg-surface-500/10 px-3 py-2 text-center dark:bg-surface-800/50 border border-(--admin-border-default)"
							>
								<div class="text-2xl font-bold tabular-nums text-(--admin-text-body)">
									{scim.activeUsers}
								</div>
								<div
									class="text-[9px] font-semibold uppercase tracking-wider text-(--admin-text-muted) mt-0.5"
								>
									{widget_scim_active_users()}
								</div>
							</div>

							<div
								class="rounded-xl bg-surface-500/10 px-3 py-2 dark:bg-surface-800/50 border border-(--admin-border-default) flex flex-col justify-between items-center relative overflow-hidden"
							>
								<div class="text-2xl font-bold tabular-nums text-(--admin-text-body)">
									{scim.syncedToday}
								</div>
								<div
									class="text-[9px] font-semibold uppercase tracking-wider text-(--admin-text-muted) mt-0.5"
								>
									{widget_scim_synced_today()}
								</div>

								<!-- Client-side mini sparkline for trend -->
								{#if syncHistory.length > 1}
									<Tooltip
										title={`${scim.syncedToday} synced today (history trend)`}
										positioning={{ placement: 'top' }}
									>
										<div class="w-16 h-3.5 overflow-visible mt-1 opacity-80 shrink-0">
											<svg viewBox="0 0 80 18" class="w-full h-full overflow-visible">
												<path
													d={linePath}
													fill="none"
													stroke-width="1.8"
													stroke-linecap="round"
													stroke-linejoin="round"
													class={scim.status === 'healthy'
														? 'stroke-success-500'
														: 'stroke-warning-500'}
												/>
											</svg>
										</div>
									</Tooltip>
								{/if}
							</div>
						</div>

						<!-- Details -->
						<div class="space-y-1 text-xs pt-1">
							<div class="flex justify-between items-center py-0.5">
								<span class="text-(--admin-text-muted)">{widget_scim_last_sync()}</span>
								<span class="font-medium font-mono text-(--admin-text-body) tabular-nums">
									{scim.lastSync}
								</span>
							</div>
							<div
								class="flex justify-between items-center py-0.5 border-b border-(--admin-border-default) pb-1"
							>
								<span class="text-(--admin-text-muted)">{widget_scim_provider()}</span>
								<span class="font-mono text-tertiary-600 dark:text-primary-500 font-semibold">
									{scim.provider}
								</span>
							</div>

							{#if scim.lastError}
								<div
									class="text-[11px] text-error-500 bg-error-500/10 dark:bg-error-900/20 p-2 rounded border border-error-500/30 dark:border-error-500/40 mt-1"
								>
									{scim.lastError}
								</div>
							{/if}
						</div>

						<!-- Health Footer -->
						<div class="mt-auto pt-2 border-t border-(--admin-border-default)">
							<Tooltip
								title={scim.endpointsHealthy
									? widget_scim_all_healthy()
									: widget_scim_some_degraded()}
								positioning={{ placement: 'top' }}
							>
								<div class="flex items-center gap-1.5 text-xs font-medium">
									<iconify-icon
										icon={scim.endpointsHealthy ? 'mdi:check-circle' : 'mdi:alert-circle'}
										width={16}
										class={scim.endpointsHealthy ? 'text-success-500' : 'text-warning-500'}
									></iconify-icon>
									<span
										class={scim.endpointsHealthy
											? 'text-success-600 dark:text-success-400'
											: 'text-warning-600'}
									>
										{scim.endpointsHealthy
											? widget_scim_all_healthy()
											: widget_scim_some_degraded()}
									</span>
								</div>
							</Tooltip>
						</div>
					{/if}
				</div>
			{/if}
		{/snippet}
	</BaseWidget>
{/if}

<style>
	path {
		transition:
			d 0.5s ease-in-out,
			stroke 0.3s;
	}
</style>
