<!--
@component WidgetDashboard
**Widget Management Dashboard with 3-Pillar Architecture Support**

Features:
- Full 3-pillar architecture visibility
- Enhanced widget metadata display
- Better filtering and search
- Improved UX with widget cards
- Multi-tenant support
- Integrated marketplace tab
-->
<script lang="ts">
	import { widgets as widgetRegistry } from '@src/stores/widget-store.svelte.ts';
	import { logger } from '@utils/logger';
	// Using iconify-icon web component
	import { onMount, untrack } from 'svelte';
	import WidgetCard from './widget-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import {
		button_cancel,
		button_retry,
		extensions_categories_aria,
		wd_clear_all_filters,
		wd_clear_all_filters_aria,
		wd_clear_search,
		wd_clear_search_aria,
		wd_error_heading,
		wd_filter_aria,
		wd_limited_access,
		wd_limited_access_desc,
		wd_loading,
		wd_no_criteria,
		wd_no_filter_part1,
		wd_no_filter_part2,
		wd_no_match_part1,
		wd_no_widgets,
		wd_search_placeholder,
		wd_uninstall,
		wd_uninstall_confirm_part1,
		wd_uninstall_confirm_part2,
		wd_uninstall_modal_title
	} from '@src/paraglide/messages';
	import Modal from '@components/ui/modal.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { SMART_TABLE_TOOLBAR } from '@components/ui/smart-table/chrome';
	import {
		listWidgets,
		unwrapWidgetList,
		setWidgetStatus,
		uninstallWidget as apiUninstallWidget,
		type WidgetListItem
	} from './widgets-api';

	interface WidgetDashboardData {
		tenantId?: string;
		user?: {
			tenantId?: string;
			role?: string;
			permissions?: string[];
		};
	}

	// Props
	const {
		data,
		initialWidgets = []
	}: { data: WidgetDashboardData; initialWidgets?: WidgetListItem[] } = $props();

	// Define the Widget type
	interface Widget {
		canDisable: boolean;
		dependencies: string[];
		description?: string;
		icon: string;
		isActive: boolean;
		isCore: boolean;
		name: string;
		pillar?: {
			input?: { exists: boolean };
			display?: { exists: boolean };
		};
	}

	function toWidgets(list: WidgetListItem[]): Widget[] {
		return list.map((w) => ({
			name: w.name,
			icon: w.icon ?? 'mdi:puzzle',
			isCore: w.isCore ?? false,
			isActive: w.isActive,
			canDisable: w.canDisable ?? true,
			dependencies: w.dependencies ?? [],
			description: w.description,
			pillar: w.pillar
		}));
	}

	// State
	let widgets: Widget[] = $state(untrack(() => toWidgets(initialWidgets)));
	let isLoading = $state(false);
	let searchQuery = $state('');
	let activeFilter = $state('all');
	let error: string | null = $state(null);

	// Get tenant info from page data or user session
	const tenantId = $derived(data?.user?.tenantId || data?.tenantId || 'default-tenant');

	// User permissions
	const userRole = $derived(data?.user?.role || 'user');
	const userPermissions = $derived(data?.user?.permissions || []);
	const canManageWidgets = $derived(
		userRole === 'admin' ||
			userRole === 'super-admin' ||
			userPermissions.includes('manage_widgets') ||
			userPermissions.includes('widget_management')
	);

	// Computed stats
	const stats = $derived({
		total: widgets.length,
		core: widgets.filter((w) => w.isCore).length,
		custom: widgets.filter((w) => !w.isCore).length,
		active: widgets.filter((w) => w.isActive).length,
		inactive: widgets.filter((w) => !w.isActive).length,
		withInput: widgets.filter((w) => w.pillar?.input?.exists).length,
		withDisplay: widgets.filter((w) => w.pillar?.display?.exists).length
	});

	// Filtered widgets
	const filteredWidgets = $derived(
		widgets.filter((widget) => {
			// Search filter
			const matchesSearch =
				searchQuery === '' ||
				widget.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
				widget.description?.toLowerCase().includes(searchQuery.toLowerCase());

			// Category filter
			let matchesFilter = false;
			switch (activeFilter) {
				case 'all':
					matchesFilter = true;
					break;
				case 'core':
					matchesFilter = widget.isCore;
					break;
				case 'custom':
					matchesFilter = !widget.isCore;
					break;
				case 'active':
					matchesFilter = widget.isActive;
					break;
				case 'inactive':
					matchesFilter = !widget.isActive;
					break;
			}

			return matchesSearch && matchesFilter;
		})
	);

	onMount(() => {
		// Keyboard shortcuts
		const handleKeyboard = (e: KeyboardEvent) => {
			// Ctrl/Cmd + F: Focus search
			if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
				e.preventDefault();
				(document.querySelector('input[type="text"]') as HTMLElement)?.focus();
			}
			// Escape: Clear search
			if (e.key === 'Escape' && searchQuery) {
				searchQuery = '';
			}
		};

		window.addEventListener('keydown', handleKeyboard);

		return () => {
			window.removeEventListener('keydown', handleKeyboard);
		};
	});

	async function loadWidgets() {
		isLoading = true;
		error = null;

		try {
			const result = await listWidgets();
			if (!result.success) {
				throw new Error(result.message || 'Failed to load widgets');
			}
			widgets = toWidgets(unwrapWidgetList(result));

			logger.debug('Loaded widgets:', {
				total: widgets.length,
				core: widgets.filter((w) => w.isCore).length,
				custom: widgets.filter((w) => !w.isCore).length
			});
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to load widgets';
			logger.error('Error loading widgets:', err);
		} finally {
			isLoading = false;
		}
	}

	let uninstallTarget = $state<string | null>(null);
	let uninstallConfirmOpen = $state(false);

	async function toggleWidget(widgetName: string) {
		if (!canManageWidgets) {
			toast.warning({
				title: 'Permission Denied',
				description: 'You do not have permission to manage widgets.'
			});
			return;
		}

		try {
			const widget = widgets.find((w) => w.name === widgetName);
			if (!widget) {
				return;
			}

			const newStatus = !widget.isActive;
			const response = await setWidgetStatus(widgetName, newStatus, tenantId);
			if (!response.success) {
				throw new Error(response.message || 'Failed to update widget status');
			}

			// Force refresh: Clear cache and reload widget store + widget list
			await widgetRegistry.initialize(tenantId);
			await loadWidgets();

			logger.debug(
				`Widget ${widgetName} ${newStatus ? 'activated' : 'deactivated'} - Store and UI refreshed`
			);
			toast.success({
				title: 'Widget Updated',
				description: `Widget "${widgetName}" is now ${newStatus ? 'active' : 'inactive'}.`
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Failed to update widget status';
			logger.error('Error toggling widget:', err);
			toast.error({
				title: 'Update Failed',
				description: message
			});
		}
	}

	function promptUninstall(widgetName: string) {
		if (!canManageWidgets) {
			toast.warning({
				title: 'Permission Denied',
				description: 'You do not have permission to uninstall widgets.'
			});
			return;
		}
		uninstallTarget = widgetName;
		uninstallConfirmOpen = true;
	}

	async function performUninstall() {
		if (!uninstallTarget) return;
		const widgetName = uninstallTarget;
		uninstallConfirmOpen = false;
		uninstallTarget = null;

		try {
			const response = await apiUninstallWidget(widgetName, tenantId);
			if (!response.success) {
				throw new Error(response.message || 'Failed to uninstall widget');
			}

			await loadWidgets();
			logger.debug(`Widget ${widgetName} uninstalled`);
			toast.success({
				title: 'Widget Uninstalled',
				description: `Widget "${widgetName}" was uninstalled successfully.`
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Failed to uninstall widget';
			logger.error('Error uninstalling widget:', err);
			toast.error({
				title: 'Uninstall Failed',
				description: message
			});
		}
	}
</script>

<div class="space-y-6 pb-6">
	{#if isLoading}
		<div class="flex items-center justify-center p-8">
			<div
				class="h-8 w-8 animate-spin rounded-full border-2 border-tertiary-600 border-t-transparent"
			></div>
			<span class="ms-3 text-lg">{wd_loading()}</span>
		</div>
	{:else if error}
		<div class="rounded border border-error-500/30 dark:border-error-500/40 preset-tonal-error p-4">
			<div class="flex items-start gap-3">
				<iconify-icon icon="mdi:alert-circle" width="24" class="mt-1 text-xl text-current"
				></iconify-icon>
				<div>
					<h3 class="font-semibold text-current">{wd_error_heading()}</h3>
					<p class="text-current">{error}</p>
					<button
						onclick={() => loadWidgets()}
						class="mt-2 rounded bg-error-500 px-3 py-1 text-sm text-white hover:bg-error-600"
					>
						{button_retry()}
					</button>
				</div>
			</div>
		</div>
	{:else}
		<!-- Permission Notice -->
		{#if !canManageWidgets}
			<div
				class="rounded border border-warning-500/30 dark:border-warning-500/40 preset-tonal-warning p-4"
			>
				<div class="flex items-start gap-3">
					<iconify-icon icon="mdi:information" width="24" class="mt-1 text-xl text-current"
					></iconify-icon>
					<div>
						<h3 class="font-semibold text-current">
							{wd_limited_access()}
						</h3>
						<p class="text-current">
							{wd_limited_access_desc()}
						</p>
					</div>
				</div>
			</div>
		{/if}

		<!-- Filters and Search — unified toolbar rhythm across all extension tabs -->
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
					placeholder={wd_search_placeholder()}
					inputClass="ps-10 pe-10"
				/>
				{#if searchQuery}
					<button
						type="button"
						onclick={() => (searchQuery = '')}
						class="absolute inset-e-3 top-1/2 -translate-y-1/2 text-(--admin-text-muted) hover:text-(--admin-text-body)"
						aria-label={wd_clear_search_aria()}
						title={wd_clear_search()}
					>
						<iconify-icon icon="mdi:close-circle" width="18" aria-hidden="true"></iconify-icon>
					</button>
				{/if}
			</div>

			<div
				class="flex flex-wrap items-center gap-1.5"
				role="group"
				aria-label={extensions_categories_aria()}
			>
				{#each [{ value: 'all' as const, label: 'All', count: stats.total, icon: 'mdi:widgets' }, { value: 'active' as const, label: 'Active', count: stats.active, icon: 'mdi:check-circle' }, { value: 'inactive' as const, label: 'Inactive', count: stats.inactive, icon: 'mdi:pause-circle' }, { value: 'core' as const, label: 'Core', count: stats.core, icon: 'mdi:puzzle' }, { value: 'custom' as const, label: 'Custom', count: stats.custom, icon: 'mdi:puzzle-plus' }] as filter (filter.value)}
					<Button
						variant={activeFilter === filter.value ? 'primary' : 'surface'}
						size="sm"
						onclick={() => (activeFilter = filter.value)}
						aria-label={wd_filter_aria({ filter: filter.label, count: filter.count })}
					>
						<iconify-icon icon={filter.icon} width="16" aria-hidden="true"></iconify-icon>
						<span>{filter.label}</span>
						<span
							class="rounded-full px-1.5 py-0.5 text-[11px] font-semibold leading-none {activeFilter ===
							filter.value
								? 'bg-surface-900/15 text-surface-950'
								: 'bg-surface-500/20 text-(--admin-text-body)'}"
						>
							{filter.count}
						</span>
					</Button>
				{/each}
			</div>
		</div>
		<!-- Widgets Grid - 2 Column Layout for Desktop -->
		<div class="mb-12 grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="widget-grid">
			{#if filteredWidgets.length === 0}
				<div
					class="col-span-full rounded border-2 border-dashed border-(--admin-border-default) bg-(--admin-bg-card) p-12 text-center"
				>
					<iconify-icon
						icon="mdi:help-circle"
						width="64"
						class="mx-auto text-6xl text-(--admin-text-muted)"
					></iconify-icon>
					<h3 class="mt-4 text-lg font-semibold text-surface-900 dark:text-surface-100">
						{wd_no_widgets()}
					</h3>
					<p class="mt-2 text-(--admin-text-muted)">
						{#if searchQuery}
							{wd_no_match_part1()}"<strong>{searchQuery}</strong>"
						{:else if activeFilter !== 'all'}
							{wd_no_filter_part1()}{activeFilter}{wd_no_filter_part2()}
						{:else}
							{wd_no_criteria()}
						{/if}
					</p>
					{#if searchQuery || activeFilter !== 'all'}
						<button
							onclick={() => {
								searchQuery = '';
								activeFilter = 'all';
							}}
							class="mt-6 inline-flex items-center gap-2 rounded bg-tertiary-600 px-6 py-3 text-sm font-medium text-white hover:bg-tertiary-700 focus:outline-none focus:ring-2 focus:ring-tertiary-500 focus:ring-offset-2"
							aria-label={wd_clear_all_filters_aria()}
						>
							<iconify-icon icon="mdi:filter-off" width="24" class="text-lg"></iconify-icon>
							{wd_clear_all_filters()}
						</button>
					{/if}
				</div>
			{:else}
				{#each filteredWidgets as widget (widget.name)}
					<WidgetCard
						{widget}
						onToggle={toggleWidget}
						onUninstall={promptUninstall}
						canManage={canManageWidgets}
					/>
				{/each}
			{/if}
		</div>
	{/if}
</div>

<Modal bind:open={uninstallConfirmOpen} title={wd_uninstall_modal_title()} size="sm">
	<div class="flex flex-col gap-4">
		<p class="text-sm text-(--admin-text-muted)">
			{wd_uninstall_confirm_part1()}
			<strong>{uninstallTarget}</strong>{wd_uninstall_confirm_part2()}
		</p>
		<div class="flex justify-end gap-2">
			<Button variant="outline" size="sm" onclick={() => (uninstallConfirmOpen = false)}>
				{button_cancel()}
			</Button>
			<Button variant="error" size="sm" onclick={performUninstall}>{wd_uninstall()}</Button>
		</div>
	</div>
</Modal>
