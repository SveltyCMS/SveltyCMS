<!--
@file src/routes/(app)/dashboard/widgets/collection-figure/index.svelte
@component
**Interactive Collection Metric Widget**

Displays key performance indicators (KPIs), sums, averages, period comparisons,
goal progress, and micro SVG sparklines for any collection in the CMS.

### Props
- `config` (DashboardWidgetConfig): Widget instance configuration and saved settings
- `label` (string): Title of the widget
- `theme` (string): 'light' | 'dark'
- `icon` (string): Iconify icon identifier
- `widgetId` (string): Unique identifier for this widget instance
- `size` (WidgetSize): Widget grid dimensions
- `onSizeChange` (function): Callback when widget size changes
- `onRemove` (function): Callback when widget is removed from dashboard

### Features:
- Direct-to-collection aggregation: Count, Sum, Avg, Min, Max
- Flexible time periods: Today, Week, Month, Year, Last 30 Days, Last 12 Months, All Time
- Previous period delta comparison (+/- % change with color-coded trend)
- Goal tracking with percentage progress bar and remaining amount
- Zero-dependency responsive SVG sparkline
- Live in-place configuration modal/drawer persisted via systemPreferences
- Direct click-through drilldown to the collection management table
-->

<script lang="ts" module>
	export const widgetMeta = {
		name: 'Collection Metric',
		icon: 'mdi:numeric',
		description:
			'Dynamic collection KPI figures, period comparisons, goal progress tracking, and SVG sparklines',
		defaultSize: { w: 1, h: 1 }
	};
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import { createAsyncResource } from '@utils/async-resource.svelte';
	import { formatMetricNumber } from '@utils/format-date';
	import type { DashboardWidgetConfig, WidgetSize } from '@src/content/types';
	import BaseWidget from '../../base-widget.svelte';
	import { systemPreferences } from '../../dashboard-preferences.svelte';
	import Button from '@components/ui/button.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import Modal from '@components/ui/modal.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import { contentLanguage } from '@src/stores/locale-store.svelte';
	import { buildCollectionDrilldownHref } from '@utils/dashboard-drilldown';
	import type {
		CollectionSourceInfo,
		MetricQueryResult
	} from '@src/services/analytics/collection-analytics-service';
	import {
		widget_figure_configure_label,
		widget_figure_configure_title,
		widget_figure_no_collection,
		widget_figure_configure_metric,
		widget_figure_vs_prev_period,
		widget_figure_goal,
		widget_figure_view_collection,
		widget_figure_live,
		widget_figure_modal_title,
		widget_figure_setting_title,
		widget_figure_title_placeholder,
		widget_figure_collection_label,
		widget_figure_loading_collections,
		widget_figure_measure,
		widget_figure_count_records,
		widget_figure_sum,
		widget_figure_average,
		widget_figure_minimum,
		widget_figure_maximum,
		widget_figure_number_field,
		widget_figure_no_number_fields,
		widget_figure_time_period,
		widget_figure_all_time,
		widget_figure_today,
		widget_figure_this_week,
		widget_figure_this_month,
		widget_figure_this_year,
		widget_figure_last_30_days,
		widget_figure_last_12_months,
		widget_figure_comparison,
		widget_figure_prev_period_pct,
		widget_figure_none,
		widget_figure_goal_target,
		widget_figure_optional,
		widget_figure_prefix,
		widget_figure_suffix,
		widget_figure_units_pct,
		widget_figure_accent_color,
		widget_figure_select_accent_aria,
		widget_figure_cancel,
		widget_figure_save
	} from '@src/paraglide/messages';

	const {
		config = undefined,
		label = 'Collection Metric',
		theme = 'light',
		icon = 'mdi:numeric',
		widgetId = undefined,
		size = { w: 1, h: 1 } as WidgetSize,
		onSizeChange = (_newSize: WidgetSize) => {},
		onRemove = () => {}
	}: {
		config?: DashboardWidgetConfig;
		label?: string;
		theme?: 'light' | 'dark';
		icon?: string;
		widgetId?: string;
		size?: WidgetSize;
		onSizeChange?: (newSize: WidgetSize) => void;
		onRemove?: () => void;
		currentUser?: unknown;
	} = $props();

	// Settings state
	let showSettingsModal = $state(false);
	let sourcesRequested = $state(false);
	const sourcesResource = createAsyncResource<string, CollectionSourceInfo[]>(
		() => (sourcesRequested ? 'sources' : null),
		async (_key, signal) => {
			const res = await fetch('/api/dashboard/analytics/sources', { signal });
			if (!res.ok) return [];
			const data = await res.json();
			const list: CollectionSourceInfo[] = Array.isArray(data) ? data : [];
			if (!selectedCollection && list.length > 0) {
				selectedCollection = list[0].id || list[0].name;
			}
			return list;
		},
		{ initialData: [] }
	);
	const sources = $derived(sourcesResource.data ?? []);

	// Widget persistent configuration
	const savedSettings = $derived((config?.settings as Record<string, any>) || {});
	// Seed the editable state once from the initial config — the $effect below
	// re-syncs it whenever the config changes externally.
	const initialSettings = untrack(() => (config?.settings as Record<string, any>) || {});
	let selectedCollection = $state(initialSettings.collectionId || '');
	let selectedMeasure = $state(initialSettings.measure || 'count');
	let selectedField = $state(initialSettings.field || '');
	let selectedPeriod = $state(initialSettings.period || 'all');
	let selectedDateField = $state(initialSettings.dateField || 'createdAt');
	let compareMode = $state(initialSettings.compare || 'previous');
	let goalValue = $state(initialSettings.goal ? String(initialSettings.goal) : '');
	let customPrefix = $state(initialSettings.prefix || '');
	let customSuffix = $state(initialSettings.suffix || '');
	let customTitle = $state(untrack(() => config?.label || label || 'Collection Metric'));
	let colorAccent = $state(initialSettings.color || 'tertiary');

	const collectionOptions = $derived(
		sources.map((src) => ({ value: src.id, label: src.label || src.name }))
	);
	const measureOptions = $derived([
		{ value: 'count', label: widget_figure_count_records() },
		{ value: 'sum', label: widget_figure_sum() },
		{ value: 'avg', label: widget_figure_average() },
		{ value: 'min', label: widget_figure_minimum() },
		{ value: 'max', label: widget_figure_maximum() }
	]);
	const periodOptions = $derived([
		{ value: 'all', label: widget_figure_all_time() },
		{ value: 'today', label: widget_figure_today() },
		{ value: 'week', label: widget_figure_this_week() },
		{ value: 'month', label: widget_figure_this_month() },
		{ value: 'year', label: widget_figure_this_year() },
		{ value: 'last30', label: widget_figure_last_30_days() },
		{ value: 'last12m', label: widget_figure_last_12_months() }
	]);
	const compareOptions = $derived([
		{ value: 'previous', label: widget_figure_prev_period_pct() },
		{ value: 'none', label: widget_figure_none() }
	]);

	// Synchronize when config changes externally
	$effect(() => {
		if (config?.settings) {
			const s = config.settings as Record<string, any>;
			if (s.collectionId !== undefined) selectedCollection = s.collectionId;
			if (s.measure !== undefined) selectedMeasure = s.measure;
			if (s.field !== undefined) selectedField = s.field;
			if (s.period !== undefined) selectedPeriod = s.period;
			if (s.dateField !== undefined) selectedDateField = s.dateField;
			if (s.compare !== undefined) compareMode = s.compare;
			if (s.goal !== undefined) goalValue = String(s.goal);
			if (s.prefix !== undefined) customPrefix = s.prefix;
			if (s.suffix !== undefined) customSuffix = s.suffix;
			if (s.color !== undefined) colorAccent = s.color;
		}
		if (config?.label) {
			customTitle = config.label;
		}
	});

	function openSettings() {
		sourcesRequested = true;
		showSettingsModal = true;
	}

	async function saveSettings() {
		showSettingsModal = false;
		if (!widgetId && !config?.id) return;
		const id = widgetId || config?.id || 'collection-figure';

		const updatedConfig: DashboardWidgetConfig = {
			id,
			component: 'collection-figure',
			icon,
			label: customTitle.trim() || 'Collection Metric',
			size,
			order: config?.order,
			gridPosition: config?.gridPosition,
			settings: {
				...savedSettings,
				collectionId: selectedCollection,
				measure: selectedMeasure,
				field: selectedField,
				period: selectedPeriod,
				dateField: selectedDateField,
				compare: compareMode,
				goal: goalValue ? Number(goalValue) : undefined,
				prefix: customPrefix,
				suffix: customSuffix,
				color: colorAccent
			}
		};

		await systemPreferences.updateWidget(updatedConfig);
	}

	// Active collection meta
	const activeSource = $derived(
		sources.find((s) => s.id === selectedCollection || s.name === selectedCollection)
	);

	const numberFieldOptions = $derived(
		activeSource && activeSource.numberFields.length > 0
			? activeSource.numberFields.map((field) => ({
					value: field.name,
					label: field.label || field.name
				}))
			: [{ value: '', label: widget_figure_no_number_fields() }]
	);

	// Construct dynamic analytics API endpoint
	const endpointUrl = $derived.by(() => {
		const targetCol = selectedCollection || savedSettings.collectionId;
		if (!targetCol) return undefined;
		const params = new URLSearchParams({
			action: 'metric',
			collectionId: targetCol,
			measure: selectedMeasure || savedSettings.measure || 'count',
			period: selectedPeriod || savedSettings.period || 'all',
			compare: compareMode || savedSettings.compare || 'previous'
		});
		const f = selectedField || savedSettings.field;
		if (f) params.set('field', f);
		const df = selectedDateField || savedSettings.dateField;
		if (df) params.set('dateField', df);
		const g = goalValue || savedSettings.goal;
		if (g) params.set('goal', String(g));

		return `/api/dashboard/analytics?${params.toString()}`;
	});

	// Formatting helpers
	function formatDisplayValue(val: number): string {
		return formatMetricNumber(val, 2);
	}

	function getAccentColorClasses(accent: string) {
		switch (accent) {
			case 'primary':
				return {
					text: 'text-tertiary-600 dark:text-primary-400',
					bg: 'bg-primary-500',
					wash: 'bg-primary-500/10'
				};
			case 'success':
				return {
					text: 'text-success-500',
					bg: 'bg-success-500',
					wash: 'bg-success-500/10'
				};
			case 'warning':
				return {
					text: 'text-warning-500',
					bg: 'bg-warning-500',
					wash: 'bg-warning-500/10'
				};
			case 'secondary':
				return {
					text: 'text-secondary-500',
					bg: 'bg-secondary-500',
					wash: 'bg-secondary-500/10'
				};
			case 'tertiary':
			default:
				return {
					text: 'text-tertiary-500',
					bg: 'bg-tertiary-500',
					wash: 'bg-tertiary-500/10'
				};
		}
	}

	const accentTheme = $derived(getAccentColorClasses(colorAccent));
</script>

<BaseWidget
	label={customTitle}
	{theme}
	endpoint={endpointUrl}
	pollInterval={15000}
	{icon}
	{widgetId}
	{size}
	{onSizeChange}
	onCloseRequest={onRemove}
>
	{#snippet children({ data: metricData }: { data: MetricQueryResult | undefined })}
		<div class="relative flex h-full flex-col justify-between overflow-hidden p-1">
			<!-- Header action bar: Configure -->
			<div class="flex items-center justify-between pb-1">
				<span class="text-xs font-medium text-(--admin-text-muted) uppercase tracking-wider">
					{metricData?.periodLabel || selectedPeriod || 'All Time'}
				</span>
				<Tooltip title={widget_figure_configure_title()} positioning={{ placement: 'top' }}>
					<Button
						variant="ghost"
						size="sm"
						class="p-1! h-auto min-w-0 text-(--admin-text-muted) hover:text-(--admin-text-muted)"
						onclick={openSettings}
						aria-label={widget_figure_configure_label()}
					>
						<iconify-icon icon="mdi:cog-outline" width={15}></iconify-icon>
					</Button>
				</Tooltip>
			</div>

			{#if !selectedCollection && !savedSettings.collectionId}
				<!-- Unconfigured state -->
				<div class="flex flex-1 flex-col items-center justify-center p-3 text-center">
					<iconify-icon
						icon="mdi:chart-timeline-variant-shimmer"
						width={32}
						class="mb-2 text-(--admin-text-muted)"
					></iconify-icon>
					<p class="text-sm font-medium text-(--admin-text-muted)">
						{widget_figure_no_collection()}
					</p>
					<Button variant="outline" size="sm" class="mt-2 text-xs" onclick={openSettings}>
						{widget_figure_configure_metric()}
					</Button>
				</div>
			{:else if metricData}
				<!-- Main Metric Figure -->
				<div class="flex flex-col gap-1">
					<div class="flex items-baseline gap-1">
						{#if customPrefix}
							<span class="text-lg font-semibold text-(--admin-text-muted)">{customPrefix}</span>
						{/if}
						<span class="font-display text-3xl font-bold tracking-tight text-(--admin-text-body)">
							{formatDisplayValue(metricData.value ?? 0)}
						</span>
						{#if customSuffix}
							<span class="text-sm font-medium text-(--admin-text-muted)">{customSuffix}</span>
						{/if}
					</div>

					<!-- Period comparison delta badge -->
					{#if metricData.pctChange !== undefined && compareMode !== 'none'}
						<div class="flex items-center gap-1.5 text-xs font-medium">
							{#if metricData.trend === 'up'}
								<span
									class="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-success-500 bg-success-500/10"
								>
									<iconify-icon icon="mdi:arrow-up" width={12}></iconify-icon>
									+{metricData.pctChange}%
								</span>
							{:else if metricData.trend === 'down'}
								<span
									class="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-error-500 bg-error-500/10"
								>
									<iconify-icon icon="mdi:arrow-down" width={12}></iconify-icon>
									{metricData.pctChange}%
								</span>
							{:else}
								<span
									class="inline-flex items-center rounded px-1.5 py-0.5 text-(--admin-text-muted) bg-surface-500/10"
								>
									0%
								</span>
							{/if}
							<span class="text-(--admin-text-muted)">{widget_figure_vs_prev_period()}</span>
						</div>
					{/if}
				</div>

				<!-- Goal Progress (if goal is set) -->
				{#if metricData.goal && metricData.pctGoal !== undefined}
					<div class="mt-2 flex flex-col gap-1">
						<div class="flex justify-between text-xs text-(--admin-text-muted)">
							<span>{widget_figure_goal()} {formatDisplayValue(metricData.goal)}</span>
							<span class="font-medium {accentTheme.text}">{metricData.pctGoal}%</span>
						</div>
						<div class="h-1.5 w-full overflow-hidden rounded-full bg-surface-500/20">
							<div
								class="h-full rounded-full transition-all duration-300 {accentTheme.bg}"
								style="width: {Math.min(100, metricData.pctGoal)}%"
							></div>
						</div>
					</div>
				{/if}

				<!-- Micro SVG Sparkline (shows if height >= 2 or size permits) -->
				{#if metricData.sparkline && metricData.sparkline.length > 1 && size.h >= 2}
					{const pts = $derived(metricData.sparkline)}
					{const min = $derived(Math.min(...pts))}
					{const max = $derived(Math.max(...pts))}
					{const range = $derived(max - min || 1)}
					{const width = $derived(180)}
					{const height = $derived(36)}
					{const coords = $derived(
						pts.map((pt, i) => {
							const x = (i / (pts.length - 1)) * width;
							const y = height - ((pt - min) / range) * (height - 8) - 4;
							return `${x.toFixed(1)},${y.toFixed(1)}`;
						})
					)}
					{const pathD = $derived(`M ${coords.join(' L ')}`)}
					{const areaD = $derived(`${pathD} L ${width},${height} L 0,${height} Z`)}
					<div class="mt-2 w-full pt-1">
						<svg
							viewBox="0 0 {width} {height}"
							class="h-9 w-full overflow-visible"
							preserveAspectRatio="none"
						>
							<defs>
								<linearGradient id="spark-grad-{widgetId}" x1="0" y1="0" x2="0" y2="1">
									<stop offset="0%" stop-color="currentColor" stop-opacity="0.25" />
									<stop offset="100%" stop-color="currentColor" stop-opacity="0.0" />
								</linearGradient>
							</defs>
							<path d={areaD} fill="url(#spark-grad-{widgetId})" class={accentTheme.text} />
							<path
								d={pathD}
								fill="none"
								stroke="currentColor"
								stroke-width="2"
								stroke-linecap="round"
								stroke-linejoin="round"
								class={accentTheme.text}
							/>
						</svg>
					</div>
				{/if}

				<!-- Drill-Down Link -->
				<div
					class="mt-2 pt-1 border-t border-surface-500/10 flex items-center justify-between text-xs"
				>
					<a
						href={buildCollectionDrilldownHref({
							language: contentLanguage.value,
							collection: selectedCollection || savedSettings.collectionId
						})}
						class="inline-flex items-center gap-1 font-medium text-(--admin-text-muted) hover:{accentTheme.text} transition-colors"
					>
						<span>{widget_figure_view_collection()}</span>
						<iconify-icon icon="mdi:arrow-right" width={12}></iconify-icon>
					</a>
					<span class="text-(--admin-text-muted)">{widget_figure_live()}</span>
				</div>
			{/if}
		</div>
	{/snippet}
</BaseWidget>

<!-- Configuration Modal -->
{#if showSettingsModal}
	<Modal
		open={showSettingsModal}
		title={widget_figure_modal_title()}
		onclose={() => (showSettingsModal = false)}
	>
		<div class="flex flex-col gap-4 p-4">
			<!-- Widget Title -->
			<div>
				<label
					for="metric-title-{widgetId}"
					class="mb-1 block text-xs font-semibold text-(--admin-text-muted)"
				>
					{widget_figure_setting_title()}
				</label>
				<Input
					id="metric-title-{widgetId}"
					bind:value={customTitle}
					placeholder={widget_figure_title_placeholder()}
				/>
			</div>

			<!-- Collection Source -->
			<div>
				<Select
					id="metric-collection-{widgetId}"
					label={widget_figure_collection_label()}
					placeholder={widget_figure_loading_collections()}
					bind:value={selectedCollection}
					options={collectionOptions}
				/>
			</div>

			<!-- Aggregation Measure -->
			<div class="grid grid-cols-2 gap-3">
				<div>
					<Select
						id="metric-measure-{widgetId}"
						label={widget_figure_measure()}
						bind:value={selectedMeasure}
						options={measureOptions}
					/>
				</div>

				{#if selectedMeasure !== 'count'}
					<div>
						<Select
							id="metric-field-{widgetId}"
							label={widget_figure_number_field()}
							bind:value={selectedField}
							options={numberFieldOptions}
						/>
					</div>
				{/if}
			</div>

			<!-- Period & Comparison -->
			<div class="grid grid-cols-2 gap-3">
				<div>
					<Select
						id="metric-period-{widgetId}"
						label={widget_figure_time_period()}
						bind:value={selectedPeriod}
						options={periodOptions}
					/>
				</div>

				<div>
					<Select
						id="metric-compare-{widgetId}"
						label={widget_figure_comparison()}
						bind:value={compareMode}
						options={compareOptions}
					/>
				</div>
			</div>

			<!-- Goal & Formatting -->
			<div class="grid grid-cols-3 gap-3">
				<div>
					<label
						for="metric-goal-{widgetId}"
						class="mb-1 block text-xs font-semibold text-(--admin-text-muted)"
					>
						{widget_figure_goal_target()}
					</label>
					<Input
						id="metric-goal-{widgetId}"
						bind:value={goalValue}
						type="number"
						placeholder={widget_figure_optional()}
					/>
				</div>
				<div>
					<label
						for="metric-prefix-{widgetId}"
						class="mb-1 block text-xs font-semibold text-(--admin-text-muted)"
					>
						{widget_figure_prefix()}
					</label>
					<Input id="metric-prefix-{widgetId}" bind:value={customPrefix} placeholder="$, €" />
				</div>
				<div>
					<label
						for="metric-suffix-{widgetId}"
						class="mb-1 block text-xs font-semibold text-(--admin-text-muted)"
					>
						{widget_figure_suffix()}
					</label>
					<Input
						id="metric-suffix-{widgetId}"
						bind:value={customSuffix}
						placeholder={widget_figure_units_pct()}
					/>
				</div>
			</div>

			<!-- Color Accent -->
			<div>
				<span class="mb-1 block text-xs font-semibold text-(--admin-text-muted)">
					{widget_figure_accent_color()}
				</span>
				<div class="flex gap-2">
					{#each ['tertiary', 'primary', 'success', 'warning', 'secondary'] as col (col)}
						<button
							type="button"
							class="h-7 w-7 rounded-full border-2 transition-transform {colorAccent === col
								? 'scale-110 border-surface-500/40 dark:border-white'
								: 'border-transparent'}"
							style="background-color: var(--color-{col}-500, #3b82f6);"
							onclick={() => (colorAccent = col)}
							aria-label={widget_figure_select_accent_aria({ color: col })}
						></button>
					{/each}
				</div>
			</div>

			<!-- Modal Actions -->
			<div class="mt-4 flex justify-end gap-2 border-t border-surface-500/20 pt-3">
				<Button variant="outline" onclick={() => (showSettingsModal = false)}>
					{widget_figure_cancel()}
				</Button>
				<Button variant="primary" onclick={saveSettings}>{widget_figure_save()}</Button>
			</div>
		</div>
	</Modal>
{/if}
