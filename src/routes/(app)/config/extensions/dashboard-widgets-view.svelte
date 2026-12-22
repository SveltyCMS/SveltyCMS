<!--
@file src/routes/(app)/config/extensions/dashboard-widgets-view.svelte
@component DashboardWidgetsView — browse, filter, and inspect installed dashboard widget packages.

### Features:
- Filter by search query, category, and license tier
- Summary stats cards for installed dashboard widgets
- Detail modal with full technical metadata, layout sizes, and docs links
- Accessible WCAG 2.2 AA, RTL-compliant, Svelte 5 runes
-->

<script lang="ts">
	import AdminCard from '@components/admin-card.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import Modal from '@components/ui/modal.svelte';
	import { SMART_TABLE_TOOLBAR } from '@components/ui/smart-table/chrome';
	import {
		button_close,
		dwv_author,
		dwv_cms_compat,
		dwv_default_grid,
		dwv_empty,
		dwv_empty_hint,
		dwv_free_tier,
		dwv_freemium_trial,
		dwv_grid,
		dwv_grid_cols,
		dwv_grid_rows,
		dwv_heading,
		dwv_inspect,
		dwv_intro,
		dwv_license_model,
		dwv_monitoring,
		dwv_plugin_label,
		dwv_plugin_req_part1,
		dwv_plugin_req_part2,
		dwv_search_aria,
		dwv_search_placeholder,
		dwv_total_widgets,
		dwv_version_sep
	} from '@src/paraglide/messages';

	interface DashboardWidgetManifest {
		id: string;
		name: string;
		description?: string;
		icon: string;
		version: string;
		sveltycms: string;
		type: 'dashboard-widget';
		author: string;
		license: 'free' | 'freemium' | 'paid';
		price?: number;
		component: string;
		defaultSize: { w: number; h: number };
		category?: 'monitoring' | 'logs' | 'content' | 'static';
		requiresPlugin?: string;
	}

	interface Props {
		data: {
			dashboardWidgets?: DashboardWidgetManifest[];
			[key: string]: any;
		};
	}

	let { data }: Props = $props();

	let searchQuery = $state('');
	let categoryFilter = $state<'all' | 'monitoring' | 'logs' | 'content' | 'static'>('all');
	let licenseFilter = $state<'all' | 'free' | 'freemium' | 'paid'>('all');
	let detailWidget = $state<DashboardWidgetManifest | null>(null);
	let detailOpen = $state(false);

	const widgets = $derived<DashboardWidgetManifest[]>(data?.dashboardWidgets ?? []);

	const stats = $derived({
		total: widgets.length,
		free: widgets.filter((w) => w.license === 'free').length,
		freemium: widgets.filter((w) => w.license === 'freemium').length,
		monitoring: widgets.filter((w) => w.category === 'monitoring').length,
		content: widgets.filter((w) => w.category === 'content').length
	});

	const filteredWidgets = $derived(
		widgets.filter((w) => {
			const query = searchQuery.trim().toLowerCase();
			const matchesQuery =
				!query ||
				w.name.toLowerCase().includes(query) ||
				w.id.toLowerCase().includes(query) ||
				(w.description?.toLowerCase().includes(query) ?? false);

			const matchesCategory =
				categoryFilter === 'all' || (w.category && w.category === categoryFilter);

			const matchesLicense = licenseFilter === 'all' || w.license === licenseFilter;

			return matchesQuery && matchesCategory && matchesLicense;
		})
	);

	function openDetail(w: DashboardWidgetManifest) {
		detailWidget = w;
		detailOpen = true;
	}
</script>

<div class="flex flex-col gap-3 sm:gap-6" data-testid="dashboard-widgets-view">
	<div class="flex flex-col gap-1 sm:gap-2">
		<h2 class="text-base sm:text-lg font-bold text-surface-900 dark:text-surface-100">
			{dwv_heading()}
		</h2>
		<p class="hidden sm:block text-sm text-(--admin-text-muted)">
			{dwv_intro()}
		</p>
	</div>

	<!-- Stats Summary Grid -->
	<div class="grid grid-cols-2 gap-2 sm:gap-3 sm:grid-cols-4" data-testid="dashboard-widgets-stats">
		<AdminCard class="flex items-center gap-2.5 sm:gap-3.5 p-2.5 sm:p-4">
			<div
				class="flex size-9 sm:size-11 shrink-0 items-center justify-center rounded preset-tonal-primary"
			>
				<iconify-icon icon="mdi:view-dashboard" width="20" aria-hidden="true"></iconify-icon>
			</div>
			<div class="min-w-0">
				<p
					class="truncate text-[11px] sm:text-xs font-medium text-surface-600 dark:text-surface-400"
				>
					{dwv_total_widgets()}
				</p>
				<p class="text-lg sm:text-xl font-bold text-surface-900 dark:text-surface-100">
					{stats.total}
				</p>
			</div>
		</AdminCard>

		<AdminCard class="flex items-center gap-2.5 sm:gap-3.5 p-2.5 sm:p-4">
			<div
				class="flex size-9 sm:size-11 shrink-0 items-center justify-center rounded preset-tonal-success"
			>
				<iconify-icon icon="mdi:gift-outline" width="20" aria-hidden="true"></iconify-icon>
			</div>
			<div class="min-w-0">
				<p
					class="truncate text-[11px] sm:text-xs font-medium text-surface-600 dark:text-surface-400"
				>
					{dwv_free_tier()}
				</p>
				<p class="text-lg sm:text-xl font-bold text-surface-900 dark:text-surface-100">
					{stats.free}
				</p>
			</div>
		</AdminCard>

		<AdminCard class="flex items-center gap-2.5 sm:gap-3.5 p-2.5 sm:p-4">
			<div
				class="flex size-9 sm:size-11 shrink-0 items-center justify-center rounded preset-tonal-tertiary"
			>
				<iconify-icon icon="mdi:star-outline" width="20" aria-hidden="true"></iconify-icon>
			</div>
			<div class="min-w-0">
				<p
					class="truncate text-[11px] sm:text-xs font-medium text-surface-600 dark:text-surface-400"
				>
					{dwv_freemium_trial()}
				</p>
				<p class="text-lg sm:text-xl font-bold text-surface-900 dark:text-surface-100">
					{stats.freemium}
				</p>
			</div>
		</AdminCard>

		<AdminCard class="flex items-center gap-2.5 sm:gap-3.5 p-2.5 sm:p-4">
			<div
				class="flex size-9 sm:size-11 shrink-0 items-center justify-center rounded preset-tonal-secondary"
			>
				<iconify-icon icon="mdi:chart-line" width="20" aria-hidden="true"></iconify-icon>
			</div>
			<div class="min-w-0">
				<p
					class="truncate text-[11px] sm:text-xs font-medium text-surface-600 dark:text-surface-400"
				>
					{dwv_monitoring()}
				</p>
				<p class="text-lg sm:text-xl font-bold text-surface-900 dark:text-surface-100">
					{stats.monitoring}
				</p>
			</div>
		</AdminCard>
	</div>

	<!-- Search & Filters — matches Content Widgets / Plugins / Marketplace toolbar rhythm -->
	<div class="{SMART_TABLE_TOOLBAR} my-2!">
		<div class="relative min-w-60 flex-1">
			<iconify-icon
				icon="mdi:magnify"
				width="20"
				aria-hidden="true"
				class="pointer-events-none absolute inset-s-3 top-1/2 -translate-y-1/2 text-(--admin-text-muted)"
			></iconify-icon>
			<Input
				type="search"
				bind:value={searchQuery}
				placeholder={dwv_search_placeholder()}
				aria-label={dwv_search_aria()}
				inputClass="ps-10 pe-10"
				data-testid="dashboard-widgets-search"
			/>
		</div>

		<div class="flex flex-wrap items-center gap-1.5">
			<!-- Category filter chips -->
			<div
				class="flex flex-wrap items-center rounded border border-(--admin-border-default) bg-(--admin-bg-chip) p-0.5"
			>
				{#each
					[
						{ id: 'all', label: 'All' },
						{ id: 'monitoring', label: 'Monitoring' },
						{ id: 'logs', label: 'Logs' },
						{ id: 'content', label: 'Content' },
						{ id: 'static', label: 'Static' }
					] as cat (cat.id)
				}
					<button
						type="button"
						onclick={() => (categoryFilter = cat.id as any)}
						aria-pressed={categoryFilter === cat.id}
						class="min-h-8 max-sm:min-h-10 rounded px-2.5 py-1 text-xs font-medium transition-colors {categoryFilter ===
						cat.id
							? 'bg-(--admin-bg-card) text-tertiary-600 dark:text-primary-400 shadow-xs'
							: 'text-(--admin-text-muted) hover:text-(--admin-text-body)'}"
					>
						{cat.label}
					</button>
				{/each}
			</div>

			<!-- License filter chips -->
			<div
				class="flex flex-wrap items-center rounded border border-(--admin-border-default) bg-(--admin-bg-chip) p-0.5"
			>
				{#each
					[
						{ id: 'all', label: 'All Tiers' },
						{ id: 'free', label: 'Free' },
						{ id: 'freemium', label: 'Freemium' }
					] as lic (lic.id)
				}
					<button
						type="button"
						onclick={() => (licenseFilter = lic.id as any)}
						aria-pressed={licenseFilter === lic.id}
						class="min-h-8 max-sm:min-h-10 rounded px-2.5 py-1 text-xs font-medium transition-colors {licenseFilter ===
						lic.id
							? 'bg-(--admin-bg-card) text-tertiary-600 dark:text-primary-400 shadow-xs'
							: 'text-(--admin-text-muted) hover:text-(--admin-text-body)'}"
					>
						{lic.label}
					</button>
				{/each}
			</div>
		</div>
	</div>

	<!-- Widgets Grid -->
	{#if filteredWidgets.length === 0}
		<div
			class="flex flex-col items-center justify-center py-16 text-center text-(--admin-text-muted)"
			data-testid="dashboard-widgets-empty"
		>
			<iconify-icon
				icon="mdi:view-dashboard-outline"
				width="48"
				class="mb-2"
				aria-hidden="true"
			></iconify-icon>
			<p class="text-base font-medium text-(--admin-text-body)">{dwv_empty()}</p>
			<p class="text-xs text-(--admin-text-muted)">
				{dwv_empty_hint()}
			</p>
		</div>
	{:else}
		<div
			class="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3"
			data-testid="dashboard-widgets-grid"
		>
			{#each filteredWidgets as widget (widget.id)}
				<AdminCard
					class="flex flex-col justify-between p-5"
					data-testid={`dashboard-widget-card-${widget.id}`}
				>
					<div class="flex flex-col gap-3">
						<div class="flex items-start justify-between gap-3">
							<div class="flex items-center gap-3">
								<div
									class="flex h-11 w-11 shrink-0 items-center justify-center rounded bg-(--admin-bg-chip) text-tertiary-600 dark:text-primary-400"
								>
									<iconify-icon
										icon={widget.icon || 'mdi:view-dashboard'}
										width="24"
										aria-hidden="true"
									></iconify-icon>
								</div>
								<div>
									<h3 class="font-bold text-surface-900 dark:text-surface-100 leading-tight">
										{widget.name}
									</h3>
									<p class="text-xs text-(--admin-text-muted) font-mono">
										v{widget.version} · {widget.id}
									</p>
								</div>
							</div>

							<Badge
								variant={
									widget.license === 'free'
										? 'success'
										: widget.license === 'freemium'
											? 'tertiary'
											: 'warning'
								}
								preset={widget.license === 'freemium' ? 'tonal' : undefined}
								color={widget.license === 'freemium' ? 'tertiary' : undefined}
								size="sm"
							>
								{widget.license === 'free'
									? 'Free'
									: widget.license === 'freemium'
										? 'Freemium'
										: 'Paid'}
							</Badge>
						</div>

						<p class="text-xs text-surface-600 dark:text-surface-400 line-clamp-2 min-h-8">
							{widget.description || 'No description provided.'}
						</p>

						<div class="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
							{#if widget.category}
								<Badge variant="surface" size="sm" class="capitalize">
									{widget.category}
								</Badge>
							{/if}
							<Badge variant="outline" size="sm">
								{widget.defaultSize.w} × {widget.defaultSize.h}
								{dwv_grid()}
							</Badge>
							{#if widget.requiresPlugin}
								<Badge variant="warning" size="sm" class="flex items-center gap-1">
									<iconify-icon
										icon="mdi:puzzle-outline"
										width="12"
										aria-hidden="true"
									></iconify-icon>
									{dwv_plugin_label()}
									{widget.requiresPlugin}
								</Badge>
							{/if}
						</div>
					</div>

					<div class="mt-4 flex items-center justify-end border-t border-surface-500/15 pt-3">
						<Button
							variant="ghost"
							size="sm"
							class="text-(--admin-text-muted)"
							onclick={() => openDetail(widget)}
							data-testid={`dashboard-widget-inspect-${widget.id}`}
						>
							{dwv_inspect()}
						</Button>
					</div>
				</AdminCard>
			{/each}
		</div>
	{/if}
</div>

<!-- Widget Detail Modal -->
<Modal
	bind:open={detailOpen}
	title={detailWidget ? `${detailWidget.name} (Dashboard Widget)` : 'Widget Details'}
	size="md"
	onclose={() => {
		detailWidget = null;
	}}
>
	{#if detailWidget}
		<div class="flex flex-col gap-4" data-testid="dashboard-widget-detail-modal">
			<div class="flex items-center gap-3">
				<div
					class="flex h-12 w-12 items-center justify-center rounded bg-(--admin-bg-chip) text-tertiary-600 dark:text-primary-400"
				>
					<iconify-icon icon={detailWidget.icon || 'mdi:view-dashboard'} width="28"></iconify-icon>
				</div>
				<div>
					<h3 class="text-base font-bold text-surface-900 dark:text-surface-100">
						{detailWidget.name}
					</h3>
					<p class="text-xs text-surface-600 dark:text-surface-400">
						ID: {detailWidget.id}
						{dwv_version_sep()}
						{detailWidget.version}
					</p>
				</div>
			</div>

			<p class="text-sm text-surface-600 dark:text-surface-400">
				{detailWidget.description || 'No description provided.'}
			</p>

			<div
				class="grid grid-cols-2 gap-3 rounded border border-surface-500/20 bg-surface-500/10 p-3 text-xs"
			>
				<div>
					<span class="text-(--admin-text-muted) block">{dwv_author()}</span>
					<span class="font-medium text-(--admin-text-body)">
						{detailWidget.author || 'SveltyCMS'}
					</span>
				</div>
				<div>
					<span class="text-(--admin-text-muted) block">{dwv_license_model()}</span>
					<span class="font-medium capitalize text-(--admin-text-body)">
						{detailWidget.license}
						{detailWidget.price ? `(€${detailWidget.price.toFixed(2)})` : ''}
					</span>
				</div>
				{#if detailWidget.sveltycms && detailWidget.sveltycms !== '>=0.0.8'}
					<div>
						<span class="text-(--admin-text-muted) block">{dwv_cms_compat()}</span>
						<span class="font-mono text-(--admin-text-body)">{detailWidget.sveltycms}</span>
					</div>
				{/if}
				<div>
					<span class="text-(--admin-text-muted) block">{dwv_default_grid()}</span>
					<span class="font-medium text-(--admin-text-body)">
						{detailWidget.defaultSize.w}
						{dwv_grid_cols()}
						{detailWidget.defaultSize.h}
						{dwv_grid_rows()}
					</span>
				</div>
			</div>

			{#if detailWidget.requiresPlugin}
				<div class="flex items-center gap-2 rounded preset-tonal-warning p-2.5 text-xs">
					<iconify-icon icon="mdi:alert-circle-outline" width="16"></iconify-icon>
					<span>
						{dwv_plugin_req_part1()} <strong>{detailWidget.requiresPlugin}</strong>{' '}
						{dwv_plugin_req_part2()}
					</span>
				</div>
			{/if}

			<div class="flex justify-end gap-2 pt-2">
				<Button variant="outline" size="sm" onclick={() => (detailOpen = false)}>
					{button_close()}
				</Button>
			</div>
		</div>
	{/if}
</Modal>
