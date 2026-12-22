<!--
@file src/routes/(app)/dashboard/widgets/system-health/index.svelte
@component
**Modern System Health Monitor - Service status & overall system state using native SVG latency sparkline**
-->

<script lang="ts" module>
	export const widgetMeta = {
		name: 'System Health',
		icon: 'mdi:heart-pulse',
		description: 'Monitor system services and overall health',
		defaultSize: { w: 2, h: 2 }
	};
</script>

<script lang="ts">
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import type { WidgetSize } from '@src/content/types';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import BaseWidget from '../../base-widget.svelte';
	import {
		dashboard_health_aria,
		dashboard_health_checking,
		dashboard_health_latency_trend,
		dashboard_health_reinitialize,
		dashboard_health_system_uptime,
		dashboard_health_uptime
	} from '@src/paraglide/messages';

	const {
		label = 'System Health',
		theme = 'light',
		icon = 'mdi:heart-pulse',
		widgetId = undefined,
		size = { w: 2, h: 2 } as WidgetSize,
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

	type SystemState = 'IDLE' | 'INITIALIZING' | 'READY' | 'DEGRADED' | 'FAILED';
	type ServiceHealth = 'healthy' | 'unhealthy' | 'initializing';

	interface ServiceStatus {
		status: ServiceHealth;
		message: string;
		error?: string;
		lastChecked?: number;
		performance?: {
			latency?: number;
			avgLatency?: number;
		};
	}

	interface HealthData {
		overallStatus: SystemState;
		components: Record<string, ServiceStatus>;
		uptime: number;
		timestamp: number;
	}

	// Local state loaded from endpoint
	let fetchedData: any = $state(null);
	let latencyHistory = $state<Record<string, number[]>>({});
	const HISTORY_MAX_POINTS = 12;

	const health = $derived(fetchedData as HealthData | null);

	const overallColor = $derived.by(() => {
		switch (health?.overallStatus) {
			case 'READY':
				return 'text-success-600 dark:text-success-400';
			case 'DEGRADED':
				return 'text-warning-600 dark:text-warning-400';
			case 'FAILED':
				return 'text-error-600 dark:text-error-400';
			case 'INITIALIZING':
				return 'text-tertiary-600 dark:text-tertiary-400';
			default:
				return 'text-(--admin-text-muted)';
		}
	});

	function getStateIcon(state: SystemState): string {
		switch (state) {
			case 'READY':
				return 'mdi:check-circle';
			case 'DEGRADED':
				return 'mdi:alert-circle';
			case 'FAILED':
				return 'mdi:close-circle';
			case 'INITIALIZING':
				return 'mdi:loading';
			default:
				return 'mdi:pause-circle';
		}
	}

	function formatUptime(ms: number): string {
		const seconds = Math.floor(ms / 1000);
		const h = Math.floor(seconds / 3600);
		const m = Math.floor((seconds % 3600) / 60);
		return h > 0 ? `${h}h ${m}m` : `${m}m`;
	}

	function formatServiceName(name: string): string {
		return name.replace(/([A-Z])/g, ' $1').replace(/^./, (str) => str.toUpperCase());
	}

	async function reinitializeSystem() {
		try {
			toast.warning('Reinitializing system...');

			const res = await fetch('/api/system/reinitialize', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ force: true })
			});

			if (res.ok) {
				const result = await res.json();
				toast.success(result.message || 'System reinitialized successfully');
			} else {
				throw new Error('Reinitialization failed');
			}
		} catch (err) {
			toast.error(
				`Reinitialization failed: ${err instanceof Error ? err.message : 'Unknown error'}`
			);
		}
	}

	function handleDataLoaded(newData: any) {
		fetchedData = newData;
		if (newData?.components) {
			for (const [name, service] of Object.entries(newData.components)) {
				const latency = (service as any).performance?.latency;
				if (latency !== undefined) {
					if (!latencyHistory[name]) {
						latencyHistory[name] = [];
					}
					latencyHistory[name].push(latency);
					if (latencyHistory[name].length > HISTORY_MAX_POINTS) {
						latencyHistory[name].shift();
					}
				}
			}
		}
	}
</script>

<BaseWidget
	{label}
	{theme}
	endpoint="/api/dashboard/health"
	pollInterval={5000}
	{icon}
	{widgetId}
	{size}
	{onSizeChange}
	onCloseRequest={onRemove}
	onDataLoaded={handleDataLoaded}
>
	{#snippet children({ data })}
		{const healthData = $derived(data as HealthData | null)}
		{const components = $derived(healthData?.components || {})}

		{#if !healthData}
			<div class="flex h-full items-center justify-center">
				<div class="flex flex-col items-center gap-3 text-(--admin-text-muted)">
					<div
						class="h-8 w-8 animate-spin rounded-full border-2 border-tertiary-500 border-t-transparent"
					></div>
					<p class="text-sm">{dashboard_health_checking()}</p>
				</div>
			</div>
		{:else}
			<div
				class="flex h-full flex-col justify-between"
				role="region"
				aria-label={dashboard_health_aria()}
			>
				{#if size.h === 1}
					<!-- Compact mode layout -->
					<div class="flex items-center justify-between text-xs px-1 w-full h-full min-h-9">
						<div class="flex items-center gap-2">
							<iconify-icon
								icon={getStateIcon(healthData.overallStatus)}
								class="text-lg {overallColor}"
							></iconify-icon>
							<div>
								<span class="font-semibold capitalize {overallColor}">
									{healthData.overallStatus}
								</span>
								<span class="text-(--admin-text-muted) ms-1">
									{dashboard_health_uptime()}
									{formatUptime(healthData.uptime)}
								</span>
							</div>
						</div>

						<div class="flex items-center gap-2 font-medium text-(--admin-text-muted)">
							{#each Object.entries(components).slice(0, 3) as [name, service] (name)}
								<Tooltip
									title={`${formatServiceName(name)}: ${service.status}`}
									positioning={{ placement: 'top' }}
								>
									<div class="flex items-center gap-1 cursor-default">
										<span class="relative flex h-1.5 w-1.5">
											<span
												class="relative inline-flex rounded-full h-1.5 w-1.5
											{service.status === 'healthy'
													? 'bg-success-500'
													: service.status === 'unhealthy'
														? 'bg-error-500'
														: 'bg-warning-500'}"
											></span>
										</span>
										<span class="text-[10px] opacity-80">
											{formatServiceName(name).substring(0, 2)}
										</span>
									</div>
								</Tooltip>
							{/each}
						</div>
					</div>
				{:else}
					<!-- Full Mode -->
					<div class="flex h-full flex-col gap-4">
						<!-- Overall Status Header -->
						<div class="flex items-center justify-between">
							<div class="flex items-center gap-3">
								<div class="relative flex h-6 w-6">
									<iconify-icon
										icon={getStateIcon(healthData.overallStatus)}
										class="text-3xl {overallColor}"
									></iconify-icon>
								</div>
								<div>
									<div class="text-lg font-bold capitalize {overallColor} leading-tight">
										{healthData.overallStatus}
									</div>
									<div class="text-xs text-(--admin-text-muted)">
										{dashboard_health_system_uptime()} • {formatUptime(healthData.uptime)}
									</div>
								</div>
							</div>

							<Button
								type="button"
								variant="outline"
								size="sm"
								onclick={reinitializeSystem}
								class="h-auto! border-warning-500/30 px-3! py-1.5! text-xs! text-warning-600 dark:text-warning-400 hover:bg-warning-500/10"
							>
								<iconify-icon icon="mdi:restart" width={16}></iconify-icon>
								{dashboard_health_reinitialize()}
							</Button>
						</div>

						<!-- Services Cards Feed -->
						<div class="flex-1 overflow-y-auto pe-1 space-y-2 custom-scroll max-h-55">
							{#each Object.entries(components) as [name, service] (name)}
								{const latency = $derived(service.performance?.latency)}
								{const history = $derived(latencyHistory[name] || [])}
								<div
									class="rounded bg-(--admin-bg-chip) p-3 border border-(--admin-border-default) flex items-center justify-between gap-3"
								>
									<div class="flex-1 min-w-0">
										<div class="flex items-center gap-1.5">
											{#if name === 'database' && service.status === 'healthy'}
												<span class="relative flex h-2 w-2">
													<span
														class="animate-ping absolute inline-flex h-full w-full rounded-full bg-success-400 opacity-75"
													></span>
													<span
														class="relative inline-flex rounded-full h-2 w-2 bg-success-500"
													></span>
												</span>
											{/if}
											<span
												class="text-sm font-semibold truncate text-(--admin-text-muted) dark:text-surface-100"
											>
												{formatServiceName(name)}
											</span>
										</div>
										<Tooltip title={service.message} positioning={{ placement: 'top' }}>
											<div class="text-xs text-(--admin-text-muted) line-clamp-1 mt-0.5">
												{service.message}
											</div>
										</Tooltip>
									</div>

									<div class="flex items-center gap-3">
										<!-- Mini SVG Latency Sparkline inside card -->
										{#if history.length > 1}
											{const maxVal = $derived(Math.max(...history, 50))}
											{const points = $derived(
												history.map((val, i) => ({
													x: (i / Math.max(1, history.length - 1)) * 40,
													y: 14 - (val / maxVal) * 12
												}))
											)}
											{const linePath = $derived(
												points
													.map(
														(p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`
													)
													.join(' ')
											)}
											<Tooltip
												title={dashboard_health_latency_trend()}
												positioning={{ placement: 'top' }}
											>
												<div class="w-10 h-4 opacity-70 hidden sm:block" aria-hidden="true">
													<svg viewBox="0 0 40 14" class="w-full h-full overflow-visible">
														<path
															d={linePath}
															fill="none"
															stroke="rgb(16, 185, 129)"
															stroke-width="1.2"
															stroke-linecap="round"
															stroke-linejoin="round"
														/>
													</svg>
												</div>
											</Tooltip>
										{/if}

										<div class="flex flex-col items-end gap-0.5">
											<Badge
												size="sm"
												variant={
													service.status === 'healthy'
														? 'success'
														: service.status === 'unhealthy'
															? 'error'
															: 'warning'
												}
												preset="tonal"
												class="font-medium"
											>
												{service.status}
											</Badge>

											{#if latency !== undefined}
												<span class="text-[9px] font-mono text-(--admin-text-muted)">
													{latency.toFixed(0)}ms
												</span>
											{/if}
										</div>
									</div>
								</div>
							{/each}
						</div>
					</div>
				{/if}
			</div>
		{/if}
	{/snippet}
</BaseWidget>
