<!--
@file src/routes/(app)/dashboard/widgets/performance/index.svelte
@component
**High-performance dashboard widget showing real-time application + system metrics with trend sparkline**
-->

<script lang="ts" module>
	export const widgetMeta = {
		name: 'Performance Monitor',
		icon: 'mdi:chart-line',
		description: 'Track system performance metrics',
		defaultSize: { w: 1, h: 2 }
	};
</script>

<script lang="ts">
	import { getClientLicenseStatus } from '@utils/client-license-cache';
	import type { LicenseStatus } from '@utils/license-manager';
	import { formatDateTime, formatNumber } from '@utils/format-date';

	let licenseStatus = $state<LicenseStatus | null>(null);

	$effect(() => {
		getClientLicenseStatus('dashboard', 'performance').then((status) => {
			licenseStatus = status;
		});
	});

	import type { WidgetSize } from '@src/content/types';
	import BaseWidget from '../../base-widget.svelte';
	import {
		dashboard_ext_premium,
		dashboard_ext_upgrade_arrow,
		widget_perf_active_logins,
		widget_perf_active_sessions,
		widget_perf_auth_success,
		widget_perf_cache,
		widget_perf_cache_hit_rate,
		widget_perf_efficiency,
		widget_perf_error_rate,
		widget_perf_errors,
		widget_perf_last_10k,
		widget_perf_loading,
		widget_perf_memory_used,
		widget_perf_node,
		widget_perf_requests,
		widget_perf_sessions,
		widget_perf_stats_aria,
		widget_perf_system,
		widget_perf_total,
		widget_perf_tracked_since,
		widget_perf_uptime,
		widget_perf_user_auths,
		widget_premium_trial_expired
	} from '@src/paraglide/messages';

	interface HealthMetrics {
		auth: { validations: number; failures: number };
		cache: { hits: number; misses: number };
		lastReset: number;
		requests: { total: number; errors: number };
		sessions: { active: number; rotations: number };
		system?: {
			memory: { used: number; total: number; external: number; rss: number };
			uptime: number;
			nodeVersion: string;
		};
	}

	const {
		label = 'Performance Monitor',
		theme = 'light',
		icon = 'mdi:chart-line',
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

	// In-memory local history for client-side sparkline
	let errorHistory = $state<number[]>([]);
	const HISTORY_MAX_POINTS = 15;

	function updateMetricsHistory(newData: any) {
		const metrics = newData as HealthMetrics | null;
		if (!metrics?.requests) return;

		const rate =
			metrics.requests.total > 0 ? (metrics.requests.errors / metrics.requests.total) * 100 : 0;

		errorHistory.push(rate);
		if (errorHistory.length > HISTORY_MAX_POINTS) {
			errorHistory.shift();
		}
	}

	function getErrorColor(rate: number): string {
		if (rate > 5) return 'text-error-500';
		if (rate > 2) return 'text-warning-500';
		return 'text-success-500';
	}

	function formatUptime(seconds: number): string {
		if (seconds < 60) return `${seconds}s`;
		if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
		if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
		return `${Math.floor(seconds / 86400)}d`;
	}

	function formatMemory(mb: number): string {
		return mb < 1024 ? `${mb} MB` : `${(mb / 1024).toFixed(1)} GB`;
	}
</script>

{#if licenseStatus && !licenseStatus.active && !licenseStatus.hasLicense}
	<BaseWidget {label} {theme} {icon} {widgetId} {size} {onSizeChange} onCloseRequest={onRemove}>
		<div
			class="flex h-full flex-col items-center justify-center text-center px-4 bg-surface-500/10 dark:bg-surface-800/50 rounded-lg"
		>
			<iconify-icon icon="mdi:lock-outline" class="text-4xl text-warning-500 mb-2"></iconify-icon>
			<h3 class="text-sm font-semibold text-(--admin-text-muted)">
				{dashboard_ext_premium()}
			</h3>
			<p class="text-xs text-(--admin-text-muted) mt-1 mb-3">
				{widget_premium_trial_expired()}
			</p>
			<a
				href="https://marketplace.sveltycms.com"
				target="_blank"
				rel="noopener noreferrer"
				class="text-xs font-medium text-primary-600 hover:text-primary-600 dark:text-primary-500"
			>
				{dashboard_ext_upgrade_arrow()}
			</a>
		</div>
	</BaseWidget>
{:else}
	<BaseWidget
		{label}
		{theme}
		endpoint="/api/dashboard/metrics?detailed=true"
		pollInterval={10000}
		{icon}
		{widgetId}
		{size}
		{onSizeChange}
		onCloseRequest={onRemove}
		onDataLoaded={updateMetricsHistory}
	>
		{#snippet children({ data })}
			{const metrics = $derived(data as HealthMetrics | null)}

			{#if !metrics}
				<div class="flex h-full items-center justify-center">
					<div class="flex flex-col items-center gap-3 text-(--admin-text-muted)">
						<div
							class="h-8 w-8 animate-spin rounded-full border-2 border-tertiary-500 border-t-transparent"
						></div>
						<p class="text-sm">{widget_perf_loading()}</p>
					</div>
				</div>
			{:else}
				{const errorRate = $derived(
					metrics.requests?.total > 0 ? (metrics.requests.errors / metrics.requests.total) * 100 : 0
				)}
				{const cacheHitRate = $derived(
					(metrics.cache?.hits ?? 0) + (metrics.cache?.misses ?? 0) > 0
						? (metrics.cache.hits / (metrics.cache.hits + metrics.cache.misses)) * 100
						: 0
				)}
				{const authSuccessRate = $derived(
					metrics.auth?.validations > 0
						? ((metrics.auth.validations - metrics.auth.failures) / metrics.auth.validations) * 100
						: 100
				)}

				{const points = $derived(
					errorHistory.map((val: number, i: number) => ({
						x: (i / Math.max(1, errorHistory.length - 1)) * 110,
						y: 24 - (Math.min(10, val) / 10) * 18 - 3 // Normalise 0-10% scale for visual precision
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
					class="flex h-full flex-col space-y-4"
					role="region"
					aria-label={widget_perf_stats_aria()}
				>
					{#if size.h === 1}
						<!-- Compact single-row layout -->
						<div class="grid grid-cols-3 gap-2">
							<div
								class="rounded bg-surface-500/10 dark:bg-surface-800 p-2.5 shadow-xs text-center border border-transparent dark:border-(--admin-border-default)"
							>
								<div
									class="text-[10px] font-semibold text-(--admin-text-muted) uppercase tracking-wider"
								>
									{widget_perf_errors()}
								</div>
								<div class="text-xl font-bold tabular-nums {getErrorColor(errorRate)} mt-0.5">
									{errorRate.toFixed(1)}%
								</div>
							</div>
							<div
								class="rounded bg-surface-500/10 dark:bg-surface-800 p-2.5 shadow-xs text-center border border-transparent dark:border-(--admin-border-default)"
							>
								<div
									class="text-[10px] font-semibold text-(--admin-text-muted) uppercase tracking-wider"
								>
									{widget_perf_cache()}
								</div>
								<div class="text-xl font-bold tabular-nums text-tertiary-500 mt-0.5">
									{cacheHitRate.toFixed(1)}%
								</div>
							</div>
							<div
								class="rounded bg-surface-500/10 dark:bg-surface-800 p-2.5 shadow-xs text-center border border-transparent dark:border-(--admin-border-default)"
							>
								<div
									class="text-[10px] font-semibold text-(--admin-text-muted) uppercase tracking-wider"
								>
									{widget_perf_sessions()}
								</div>
								<div class="text-xl font-bold tabular-nums text-violet-500 mt-0.5">
									{metrics.sessions?.active ?? 0}
								</div>
							</div>
						</div>
					{:else}
						<!-- Key Health Indicators -->
						<div class="grid grid-cols-2 gap-3">
							<div
								class="rounded-2xl bg-surface-500/10 p-4 dark:bg-surface-800 shadow-xs border border-transparent dark:border-(--admin-border-default) flex justify-between items-end"
							>
								<div>
									<div class="text-xs font-semibold text-(--admin-text-muted) mb-1">
										{widget_perf_error_rate()}
									</div>
									<div class="text-3xl font-bold tabular-nums {getErrorColor(errorRate)}">
										{errorRate.toFixed(1)}%
									</div>
									<div class="text-[10px] text-(--admin-text-muted) mt-1">
										{widget_perf_last_10k()}
									</div>
								</div>

								{#if errorHistory.length > 1}
									<div class="w-27.5 h-8 overflow-visible pb-1 pe-1 shrink-0">
										<svg viewBox="0 0 110 24" class="w-full h-full overflow-visible">
											<path
												d={linePath}
												fill="none"
												stroke-width="2"
												stroke-linecap="round"
												stroke-linejoin="round"
												class={errorRate > 5
													? 'stroke-error-500'
													: errorRate > 2
														? 'stroke-warning-500'
														: 'stroke-success-500'}
											/>
										</svg>
									</div>
								{/if}
							</div>

							<div
								class="rounded-2xl bg-surface-500/10 p-4 dark:bg-surface-800 shadow-xs border border-transparent dark:border-(--admin-border-default)"
							>
								<div class="text-xs font-semibold text-(--admin-text-muted) mb-1">
									{widget_perf_cache_hit_rate()}
								</div>
								<div class="text-3xl font-bold tabular-nums text-tertiary-500">
									{cacheHitRate.toFixed(1)}%
								</div>
								<div class="text-[10px] text-(--admin-text-muted) mt-1">
									{widget_perf_efficiency()}
								</div>
							</div>

							<div
								class="rounded-2xl bg-surface-500/10 p-4 dark:bg-surface-800 shadow-xs border border-transparent dark:border-(--admin-border-default)"
							>
								<div class="text-xs font-semibold text-(--admin-text-muted) mb-1">
									{widget_perf_auth_success()}
								</div>
								<div class="text-3xl font-bold tabular-nums text-success-500">
									{authSuccessRate.toFixed(1)}%
								</div>
								<div class="text-[10px] text-(--admin-text-muted) mt-1">
									{widget_perf_user_auths()}
								</div>
							</div>

							<div
								class="rounded-2xl bg-surface-500/10 p-4 dark:bg-surface-800 shadow-xs border border-transparent dark:border-(--admin-border-default)"
							>
								<div class="text-xs font-semibold text-(--admin-text-muted) mb-1">
									{widget_perf_active_sessions()}
								</div>
								<div class="text-3xl font-bold tabular-nums text-violet-500">
									{metrics.sessions?.active ?? 0}
								</div>
								<div class="text-[10px] text-(--admin-text-muted) mt-1">
									{widget_perf_active_logins()}
								</div>
							</div>
						</div>

						<!-- System & Request Details -->
						<div class="flex-1 grid grid-cols-1 gap-4 text-sm">
							<!-- Requests -->
							<div class="space-y-2">
								<h4
									class="text-xs font-semibold text-(--admin-text-muted) uppercase tracking-wider px-1"
								>
									{widget_perf_requests()}
								</h4>
								<div
									class="flex justify-between items-center bg-surface-500/10 dark:bg-surface-800 rounded px-4 py-2.5 border border-transparent dark:border-(--admin-border-default)"
								>
									<span class="text-(--admin-text-muted)">{widget_perf_total()}</span>
									<span class="font-mono font-semibold tabular-nums text-(--admin-text-body)">
										{formatNumber(metrics.requests.total)}
									</span>
								</div>
								<div
									class="flex justify-between items-center bg-surface-500/10 dark:bg-surface-800 rounded px-4 py-2.5 border border-transparent dark:border-(--admin-border-default)"
								>
									<span class="text-(--admin-text-muted)">{widget_perf_errors()}</span>
									<span class="font-mono font-semibold tabular-nums text-error-500">
										{metrics.requests.errors}
									</span>
								</div>
							</div>

							<!-- System Info -->
							{#if metrics.system}
								<div class="space-y-2">
									<h4
										class="text-xs font-semibold text-(--admin-text-muted) uppercase tracking-wider px-1"
									>
										{widget_perf_system()}
									</h4>
									<div
										class="rounded bg-surface-500/10 dark:bg-surface-800 p-4 space-y-3 border border-transparent dark:border-(--admin-border-default)"
									>
										<div class="flex justify-between">
											<span class="text-(--admin-text-muted)">{widget_perf_memory_used()}</span>
											<span class="font-mono text-(--admin-text-body) tabular-nums">
												{formatMemory(metrics.system.memory.used)}
												<span class="text-xs text-(--admin-text-muted)">
													/ {formatMemory(metrics.system.memory.total)}
												</span>
											</span>
										</div>
										<div class="flex justify-between">
											<span class="text-(--admin-text-muted)">{widget_perf_uptime()}</span>
											<span class="font-mono text-(--admin-text-body) tabular-nums">
												{formatUptime(metrics.system.uptime)}
											</span>
										</div>
										{#if size.w >= 2}
											<div
												class="flex justify-between border-t border-(--admin-border-default) pt-2.5 mt-1"
											>
												<span class="text-(--admin-text-muted)">{widget_perf_node()}</span>
												<span class="font-mono text-xs text-(--admin-text-muted)">
													{metrics.system.nodeVersion}
												</span>
											</div>
										{/if}
									</div>
								</div>
							{/if}
						</div>

						<!-- Last Reset timestamp row -->
						{#if metrics.lastReset}
							<div
								class="flex justify-between items-center text-[10px] text-(--admin-text-muted) pt-2 border-t border-(--admin-border-default) px-1"
							>
								<span>{widget_perf_tracked_since()}</span>
								<span class="font-mono font-medium">
									{formatDateTime(metrics.lastReset, {
										dateStyle: 'short',
										timeStyle: 'short'
									})}
								</span>
							</div>
						{/if}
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
