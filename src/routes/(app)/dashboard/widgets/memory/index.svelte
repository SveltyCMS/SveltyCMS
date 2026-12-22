<!-- 
@file src/routes/(app)/dashboard/widgets/memory/index.svelte
@component
**High-performance Memory Usage Widget using native SVG with Swap and compact support**

### Props
- `label` (string): The label for the widget (default: 'Memory Usage')
- `theme` (string): Theme mode ('light' | 'dark')
- `icon` (string): Icon identifier (default: 'mdi:memory')
- `size` (WidgetSize): Widget dimensions (default: { w: 1, h: 2 })

### Features:
- Concentric SVG rings for RAM and Swap (if available)
- Compact row layout for `h:1` size
- Pure SVG rendering with hover interactions
- Complete dark-mode and WCAG keyboard/screen-reader accessibility
-->
<script lang="ts" module>
	export const widgetMeta = {
		name: 'Memory Usage',
		icon: 'mdi:memory',
		defaultSize: { w: 1, h: 2 }
	};
</script>

<script lang="ts">
	import Tooltip from '@components/ui/tooltip.svelte';
	import type { WidgetSize } from '@src/content/types';
	import BaseWidget from '../../base-widget.svelte';
	import {
		dashboard_memory_aria,
		dashboard_memory_chart_aria,
		dashboard_memory_free,
		dashboard_memory_loading,
		dashboard_memory_pct_used,
		dashboard_memory_please_wait,
		dashboard_memory_ram_used,
		dashboard_memory_swap,
		dashboard_memory_swap_memory,
		dashboard_memory_total,
		dashboard_memory_used
	} from '@src/paraglide/messages';

	const {
		label = 'Memory Usage',
		theme = 'light',
		icon = 'mdi:memory',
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

	let activeRing = $state(false); // subtle hover glow effect
</script>

<BaseWidget
	{label}
	{theme}
	endpoint="/api/dashboard/system-info?type=memory"
	pollInterval={10000}
	{icon}
	{widgetId}
	{size}
	{onSizeChange}
	onCloseRequest={onRemove}
>
	{#snippet children({ data })}
		{const mem = $derived(
			(() => {
				const info = data?.memoryInfo;
				const totalObj = (typeof info?.total === 'object' ? info.total : info?.totalObj) || {};

				const totalBytes = Number(
					info?.totalBytes ?? (typeof info?.total === 'number' ? info.total : 0)
				);
				const usedBytes = Number(info?.usedBytes ?? 0);
				const freeBytes = Number(
					info?.freeBytes ?? (totalBytes > usedBytes ? totalBytes - usedBytes : 0)
				);
				const usagePercent = Number(info?.usagePercent ?? 0);

				let totalMb =
					totalBytes > 0 ? totalBytes / (1024 * 1024) : Number(totalObj.totalMemMb ?? 0);
				let usedMb = usedBytes > 0 ? usedBytes / (1024 * 1024) : Number(totalObj.usedMemMb ?? 0);
				let freeMb = freeBytes > 0 ? freeBytes / (1024 * 1024) : Number(totalObj.freeMemMb ?? 0);
				let percent =
					usagePercent > 0
						? usagePercent
						: Number(totalObj.usedMemPercentage ?? (totalMb > 0 ? (usedMb / totalMb) * 100 : 0));

				if (totalMb === 0 && (usedMb > 0 || freeMb > 0)) {
					totalMb = usedMb + freeMb;
				}

				const swapObj = data?.memoryInfo?.swap;
				const swapUsedMb = swapObj ? Number(swapObj.usedMemMb ?? 0) : 0;
				const swapFreeMb = swapObj ? Number(swapObj.freeMemMb ?? 0) : 0;
				const swapTotalMb = swapUsedMb + swapFreeMb;
				const swapPercent = swapObj ? Number(swapObj.usedMemPercentage ?? 0) : null;

				return {
					totalGB: totalMb / 1024,
					usedGB: usedMb / 1024,
					freeGB: freeMb / 1024,
					percent: Math.min(100, Math.max(0, percent)),
					level: percent > 80 ? 'high' : percent > 60 ? 'medium' : 'low',
					freePercent: Math.max(0, 100 - percent),

					swapTotalGB: swapTotalMb / 1024,
					swapUsedGB: swapUsedMb / 1024,
					swapFreeGB: swapFreeMb / 1024,
					swapPercent: swapPercent !== null ? Math.min(100, Math.max(0, swapPercent)) : null,
					swapLevel:
						swapPercent !== null
							? swapPercent > 80
								? 'high'
								: swapPercent > 60
									? 'medium'
									: 'low'
							: 'low'
				};
			})()
		)}

		{#if data?.memoryInfo}
			<div
				class="flex h-full flex-col justify-between space-y-4"
				role="region"
				aria-label={dashboard_memory_aria()}
			>
				{#if size.h === 1}
					<!-- Compact single-row layout -->
					<div class="flex items-center justify-between text-xs px-1 w-full h-full min-h-9">
						<div class="flex items-center gap-2">
							<div class="relative flex h-2.5 w-2.5">
								<span
									class="absolute inline-flex h-full w-full rounded-full opacity-75 animate-ping {mem.level ===
									'high'
										? 'bg-error-400'
										: mem.level === 'medium'
											? 'bg-warning-400'
											: 'bg-success-400'}"
								></span>
								<span
									class="relative inline-flex rounded-full h-2.5 w-2.5 {mem.level === 'high'
										? 'bg-error-500'
										: mem.level === 'medium'
											? 'bg-warning-500'
											: 'bg-success-500'}"
								></span>
							</div>
							<span class="font-bold tabular-nums text-sm">{mem.percent.toFixed(1)}%</span>
							<span
								class="text-(--admin-text-muted) dark:text-(--admin-text-muted) font-semibold uppercase tracking-wider text-[10px]"
							>
								RAM
							</span>
						</div>
						<div class="flex items-center gap-2 text-end">
							<span class="font-semibold text-(--admin-text-body) tabular-nums">
								{mem.usedGB.toFixed(1)} / {mem.totalGB.toFixed(0)} GB
							</span>
							{#if mem.swapPercent !== null}
								<span class="text-(--admin-text-muted) dark:text-(--admin-text-muted)">
									| {dashboard_memory_swap()}
									<span class="font-semibold text-(--admin-text-muted)">
										{mem.swapPercent.toFixed(0)}%
									</span>
								</span>
							{/if}
						</div>
					</div>
				{:else}
					<!-- Header Status -->
					<div class="flex items-center justify-between">
						<div class="flex items-center gap-3">
							<div class="relative">
								<div
									class="h-4 w-4 rounded-full {mem.level === 'high'
										? 'bg-error-500'
										: mem.level === 'medium'
											? 'bg-warning-500'
											: 'bg-success-500'}"
								></div>
								<div
									class="absolute inset-0 h-4 w-4 rounded-full {mem.level === 'high'
										? 'bg-error-500'
										: mem.level === 'medium'
											? 'bg-warning-500'
											: 'bg-success-500'} animate-ping opacity-75"
								></div>
							</div>
							<div>
								<span class="text-3xl font-semibold tabular-nums tracking-tighter">
									{mem.percent.toFixed(1)}
								</span>
								<span class="text-xl font-medium text-(--admin-text-muted)">%</span>
							</div>
							<span
								class="text-sm {theme === 'dark'
									? 'text-(--admin-text-muted)'
									: 'text-(--admin-text-muted)'}"
							>
								{dashboard_memory_used()}
							</span>
						</div>

						<div class="text-end">
							<div class="text-sm font-medium tabular-nums">
								{mem.freeGB.toFixed(1)} GB
								<span
									class="text-xs {theme === 'dark'
										? 'text-(--admin-text-muted)'
										: 'text-(--admin-text-muted)'}"
								>
									{dashboard_memory_free()}
								</span>
							</div>
						</div>
					</div>

					<!-- SVG Concentric Doughnuts -->
					<div class="relative flex items-center justify-center py-2" style="min-height: 148px;">
						<Tooltip
							title={`${mem.usedGB.toFixed(1)} GB used of ${mem.totalGB.toFixed(1)} GB RAM (${mem.percent.toFixed(1)}%)`}
							positioning={{ placement: 'top' }}
						>
							<div
								class="relative focus:outline-hidden"
								onmouseenter={() => (activeRing = true)}
								onmouseleave={() => (activeRing = false)}
								role="img"
								aria-label={dashboard_memory_chart_aria()}
							>
								<svg
									width="148"
									height="148"
									viewBox="0 0 42 42"
									class="transform -rotate-90 overflow-visible"
								>
									<!-- Outer RAM background ring -->
									<circle
										cx="21"
										cy="21"
										r="15.915"
										fill="none"
										class="stroke-surface-500/20 dark:stroke-surface-500/30"
										stroke-width="3"
									/>
									<!-- Outer RAM progress ring -->
									<circle
										cx="21"
										cy="21"
										r="15.915"
										fill="none"
										stroke-width="3"
										stroke-dasharray="100"
										stroke-dashoffset={100 - mem.percent}
										stroke-linecap="round"
										class="transition-all duration-700 ease-out {mem.level === 'high'
											? 'stroke-error-500'
											: mem.level === 'medium'
												? 'stroke-warning-500'
												: 'stroke-success-500'}"
										style="filter: {activeRing ? 'brightness(1.08)' : 'none'};"
									/>

									<!-- Inner Swap Rings (if available in the backend) -->
									{#if mem.swapPercent !== null}
										<!-- Inner Swap background ring -->
										<circle
											cx="21"
											cy="21"
											r="12.5"
											fill="none"
											class="stroke-surface-500/15 dark:stroke-surface-500/25"
											stroke-width="1.8"
										/>
										<!-- Inner Swap progress ring -->
										<circle
											cx="21"
											cy="21"
											r="12.5"
											fill="none"
											stroke-width="1.8"
											stroke-dasharray="78.54"
											stroke-dashoffset={78.54 * (1 - mem.swapPercent / 100)}
											stroke-linecap="round"
											class="transition-all duration-700 ease-out {mem.swapLevel === 'high'
												? 'stroke-error-500'
												: mem.swapLevel === 'medium'
													? 'stroke-warning-500'
													: 'stroke-tertiary-500 dark:stroke-primary-500'}"
										/>
									{/if}
								</svg>

								<!-- Center Content -->
								<div
									class="absolute inset-0 flex flex-col items-center justify-center pointer-events-none"
								>
									<span class="text-3xl font-semibold tabular-nums text-(--admin-text-body)">
										{mem.percent.toFixed(0)}
									</span>
									<span
										class="text-[9px] font-bold tracking-widest uppercase text-(--admin-text-muted)"
									>
										{dashboard_memory_ram_used()}
									</span>
								</div>
							</div>
						</Tooltip>
					</div>

					<!-- Statistics -->
					<div class="space-y-4">
						<div
							class="grid {size.w === 1 ? 'grid-cols-2' : 'grid-cols-3'} gap-4 text-center text-sm"
						>
							<div>
								<div
									class={
										theme === 'dark' ? 'text-(--admin-text-muted)' : 'text-(--admin-text-muted)'
									}
								>
									{dashboard_memory_total()}
								</div>
								<div class="font-semibold tabular-nums mt-0.5">{mem.totalGB.toFixed(1)} GB</div>
							</div>
							<div>
								<div
									class={
										theme === 'dark' ? 'text-(--admin-text-muted)' : 'text-(--admin-text-muted)'
									}
								>
									{dashboard_memory_used()}
								</div>
								<div
									class="font-semibold tabular-nums mt-0.5 {mem.level === 'high'
										? 'text-error-500'
										: mem.level === 'medium'
											? 'text-warning-500'
											: 'text-success-500'}"
								>
									{mem.usedGB.toFixed(1)} GB
								</div>
							</div>
							{#if size.w > 1}
								<div>
									<div
										class={
											theme === 'dark' ? 'text-(--admin-text-muted)' : 'text-(--admin-text-muted)'
										}
									>
										{dashboard_memory_free()}
									</div>
									<div class="font-semibold tabular-nums mt-0.5">{mem.freeGB.toFixed(1)} GB</div>
								</div>
							{/if}
						</div>

						<!-- Compact Swap Stats sub-section -->
						{#if mem.swapPercent !== null}
							<div class="border-t border-(--admin-border-default) pt-2.5">
								<div
									class="flex justify-between text-xs font-semibold text-(--admin-text-muted) mb-1.5 px-1"
								>
									<span>{dashboard_memory_swap_memory()}</span>
									<span class="tabular-nums">
										{mem.swapPercent.toFixed(0)}{dashboard_memory_pct_used()}
									</span>
								</div>
								<div class="grid grid-cols-3 gap-2 text-center text-xs">
									<div>
										<div class="text-[10px] text-(--admin-text-muted)">
											{dashboard_memory_total()}
										</div>
										<div class="font-medium text-(--admin-text-body) tabular-nums">
											{mem.swapTotalGB.toFixed(1)} GB
										</div>
									</div>
									<div>
										<div class="text-[10px] text-(--admin-text-muted)">
											{dashboard_memory_used()}
										</div>
										<div class="font-medium text-(--admin-text-body) tabular-nums">
											{mem.swapUsedGB.toFixed(1)} GB
										</div>
									</div>
									<div>
										<div class="text-[10px] text-(--admin-text-muted)">
											{dashboard_memory_free()}
										</div>
										<div class="font-medium text-(--admin-text-body) tabular-nums">
											{mem.swapFreeGB.toFixed(1)} GB
										</div>
									</div>
								</div>
							</div>
						{/if}
					</div>
				{/if}
			</div>
		{:else}
			<div
				class="flex h-full flex-col items-center justify-center space-y-3"
				role="status"
				aria-live="polite"
			>
				<div
					class="h-8 w-8 animate-spin rounded-full border-2 border-success-500 border-t-transparent"
				></div>
				<div class="text-center">
					<div class="text-sm font-medium text-(--admin-text-body)">
						{dashboard_memory_loading()}
					</div>
					<div
						class="text-xs {theme === 'dark'
							? 'text-(--admin-text-muted)'
							: 'text-(--admin-text-muted)'}"
					>
						{dashboard_memory_please_wait()}
					</div>
				</div>
			</div>
		{/if}
	{/snippet}
</BaseWidget>

<style>
	circle {
		transition:
			stroke-dashoffset 0.8s cubic-bezier(0.4, 0, 0.2, 1),
			stroke 0.3s;
	}
</style>
