<!--
@file src/routes/(app)/config/access-management/website-tokens.svelte
@component
**Website tokens access management — Smart Table server mode.**

### Features
- `createSmartTable({ mode: 'server', onQueryChange })` owns page/sort/selection
- API fetch for `/api/website-tokens` driven by one controller
- Shared table chrome (matches entry-list / users / media)
- Create / delete / bulk delete tokens + permission picker
-->

<script lang="ts">
	import TableFilter from '@src/components/system/table/table-filter.svelte';
	import { createSmartTable } from '@components/ui/smart-table/create-smart-table.svelte';
	import type { TableDensity } from '@components/ui/smart-table/types';
	import {
		pinCellClass,
		SMART_TABLE,
		SMART_TABLE_COLUMN_MANAGER,
		SMART_TABLE_ROW_HOVER,
		SMART_TABLE_ROW_SELECTED,
		SMART_TABLE_TD,
		SMART_TABLE_TH,
		SMART_TABLE_THEAD,
		SMART_TABLE_TOOLBAR
	} from '@components/ui/smart-table/chrome';
	import SmartTableShell from '@components/ui/smart-table/smart-table-shell.svelte';
	import ColumnResizeHandle from '@components/ui/smart-table/column-resize-handle.svelte';
	import {
		common_drag_reorder,
		tokens_action,
		tokens_copy_aria,
		tokens_current_tenant,
		tokens_delete_selected,
		tokens_drag_columns_aria,
		tokens_drag_hint,
		tokens_empty_title,
		tokens_existing,
		tokens_expired,
		tokens_generate,
		tokens_generate_heading,
		tokens_global,
		tokens_heading,
		tokens_intro,
		tokens_name_placeholder,
		tokens_never,
		tokens_no_permissions_match,
		tokens_permissions,
		tokens_permissions_hint_part1,
		tokens_permissions_hint_part2,
		tokens_read_only,
		tokens_search_aria,
		tokens_search_placeholder
	} from '@src/paraglide/messages';
	import type { Permission } from '@src/databases/auth/types';
	import type { TokenUserRef } from './website-tokens-api';
	import type { DatabaseId, WebsiteToken } from '@src/content/types';
	import { globalLoadingStore, loadingOperations } from '@src/stores/loading-store.svelte.ts';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { showConfirm } from '@utils/modal.svelte';
	import { formatDate } from '@utils/format-date';
	import { onMount, untrack } from 'svelte';
	import { flip } from 'svelte/animate';
	import { SvelteDate, SvelteURLSearchParams } from 'svelte/reactivity';
	import { attachDraggable, attachDroppable } from '@thisux/sveltednd';
	import type { DragDropState } from '@thisux/sveltednd';
	import AdminCard from '@components/admin-card.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import {
		listUsersForTokens,
		listWebsiteTokens,
		unwrapWebsiteTokensList,
		createWebsiteToken,
		deleteWebsiteTokenById,
		bulkDeleteWebsiteTokens as apiBulkDeleteWebsiteTokens
	} from './website-tokens-api';
	import SmartTableSavedViewsMenu from '@components/ui/smart-table/smart-table-saved-views-menu.svelte';
	import type { SmartTableSavedView } from '@utils/smart-table-saved-views';

	interface TableHeader {
		id: string;
		key: string;
		label: string;
		visible: boolean;
	}

	let { permissions = [] }: { permissions: Permission[] } = $props();

	let users: TokenUserRef[] = $state([]);

	const userMap = $derived(new Map(users.map((u) => [u._id, u.username || u.email])));

	let newTokenName = $state('');
	let selectedPermissions: string[] = $state([]);
	let expirationOption = $state('90d');
	let customExpirationDate = $state('');
	let permissionSearchTerm = $state('');
	let tenantScope = $state('current');

	let showSecretMap: Record<string, boolean> = $state({});

	let globalSearchValue = $state('');
	let searchShow = $state(false);
	let filterShow = $state(false);
	let columnShow = $state(false);
	let density = $state<TableDensity>('normal');
	let filters: Record<string, string | undefined> = $state({});

	/** Single controller: page/sort/selection drive API refetch (server mode). */
	const smartTable = createSmartTable({
		mode: 'server',
		pageSize: 10,
		layoutKey: 'website-tokens-table',
		initialSort: { sortedBy: 'createdAt', isSorted: -1 },
		getRowId: (row) => String((row as unknown as WebsiteToken)._id ?? ''),
		onQueryChange: () => {
			fetchTokens().catch(() => {});
		}
	});

	const viewsScope = 'website-tokens';
	function getSavedViewSnapshot() {
		return {
			filters: { ...filters } as Record<string, string>,
			search: globalSearchValue,
			sort: smartTable.sort,
			pageSize: smartTable.pagination.pageSize
		};
	}
	function applySavedView(view: SmartTableSavedView) {
		if (view.filters) filters = { ...view.filters } as Record<string, string | undefined>;
		if (view.search != null) globalSearchValue = view.search;
		if (view.sort?.sortedBy) smartTable.setSort(view.sort.sortedBy, { emit: false });
		if (view.pageSize) smartTable.setPageSize(view.pageSize, { emit: false });
		fetchTokens().catch(() => {});
	}

	const tokens = $derived(smartTable.rows as unknown as WebsiteToken[]);
	const totalItems = $derived(smartTable.pagination.totalItems);
	const pagesCount = $derived(smartTable.pagination.pagesCount);
	const currentPage = $derived(smartTable.pagination.currentPage);
	const rowsPerPage = $derived(smartTable.pagination.pageSize);
	const sorting = $derived(smartTable.sort);

	const tableHeaders = [
		{ label: 'Name', key: 'name' },
		{ label: 'Token', key: 'token' },
		{ label: 'Scope', key: 'tenantId' },
		{ label: 'Expiration', key: 'expiresAt' },
		{ label: 'Created At', key: 'createdAt' },
		{ label: 'Created By', key: 'createdBy' }
	];

	const expirationOptions = [
		{ value: '30d', label: '30 Days' },
		{ value: '90d', label: '90 Days' },
		{ value: '1y', label: '1 Year' },
		{ value: 'never', label: 'Never (Use with caution)' },
		{ value: 'custom', label: 'Custom Date' }
	];

	const tenantScopeOptions = [
		{ value: 'current', label: 'Current Tenant' },
		{ value: 'global', label: 'Global (all tenants)' }
	];

	let displayTableHeaders = $state(
		tableHeaders.map((h) => ({ ...h, visible: true, id: `header-${h.key}` }))
	);
	let selectAllColumns = $state(true);

	function handleColumnDrop(state: DragDropState<TableHeader>) {
		const dragged = state.draggedItem;
		if (!dragged) return;

		const fromIndex = displayTableHeaders.findIndex(
			(h) => h.id === dragged.id || (Boolean(dragged.key) && h.key === dragged.key)
		);
		if (fromIndex < 0) return;
		const targetEl = state.targetElement?.closest('[data-header-id]') as HTMLElement | null;
		const targetHeaderId = targetEl?.dataset?.headerId;

		if (
			targetHeaderId &&
			(targetHeaderId === dragged.id || targetHeaderId === displayTableHeaders[fromIndex].id)
		) {
			return;
		}

		let targetIndex: number;
		if (targetHeaderId) {
			targetIndex = displayTableHeaders.findIndex((h) => h.id === targetHeaderId);
			if (targetIndex >= 0 && state.dropPosition === 'after') targetIndex++;
		} else {
			targetIndex = displayTableHeaders.length;
		}
		if (targetIndex < 0) targetIndex = displayTableHeaders.length;
		targetIndex = Math.max(0, Math.min(targetIndex, displayTableHeaders.length));

		if (fromIndex === targetIndex) return;
		displayTableHeaders = untrack(() => {
			const newItems = [...displayTableHeaders];
			const [movedItem] = newItems.splice(fromIndex, 1);
			const adjusted = fromIndex < targetIndex ? targetIndex - 1 : targetIndex;
			newItems.splice(adjusted, 0, movedItem);
			return newItems;
		});
	}

	const filteredAvailablePermissions = $derived(
		permissions.filter(
			(p) =>
				p.name.toLowerCase().includes(permissionSearchTerm.toLowerCase()) ||
				p.action.toLowerCase().includes(permissionSearchTerm.toLowerCase())
		)
	);

	function handleCheckboxChange() {
		const allColumnsVisible = displayTableHeaders.every((header) => header.visible);
		displayTableHeaders = displayTableHeaders.map((header) => ({
			...header,
			visible: !allColumnsVisible
		}));
		selectAllColumns = !allColumnsVisible;
	}

	function handleInputChange(value: string, headerKey: string) {
		if (value) {
			filters = { ...filters, [headerKey]: value };
		} else {
			const newFilters = { ...filters };
			delete newFilters[headerKey];
			filters = newFilters;
		}
	}

	function toggleSelectAllPermissions() {
		if (selectedPermissions.length === permissions.length) {
			selectedPermissions = [];
		} else {
			selectedPermissions = permissions.map((p) => p._id);
		}
	}

	onMount(async () => {
		// Tokens load via smartTable query effect / initial search effect
		await fetchUsers();
	});

	async function fetchUsers() {
		try {
			const list = await listUsersForTokens();
			if (list.length === 0) {
				// Empty is valid; only toast when API clearly failed (success false path returns [])
				users = [];
				return;
			}
			users = list;
		} catch {
			toast.error('An error occurred while fetching users');
		}
	}

	async function fetchTokens(options: { bypassCache?: boolean } = {}) {
		const pageVal = smartTable.pagination.currentPage;
		const pageSizeVal = smartTable.pagination.pageSize;
		const sortingVal = smartTable.sort;
		const globalSearchValueVal = globalSearchValue;
		const filtersVal = filters;

		await globalLoadingStore.withLoading(
			loadingOperations.tokenGeneration,
			async () => {
				const params = new SvelteURLSearchParams();
				params.set('page', String(pageVal));
				params.set('limit', String(pageSizeVal));
				params.set('sort', sortingVal.sortedBy || 'createdAt');
				if (options.bypassCache) {
					// A list read right after a create/delete must not be answered from
					// the response cache (invalidation is debounced), so ask for a fresh
					// row set explicitly.
					params.set('nocache', 'true');
				}
				if (sortingVal.isSorted !== 0) {
					params.set('order', sortingVal.isSorted === 1 ? 'asc' : 'desc');
				}

				if (globalSearchValueVal) {
					params.set('search', globalSearchValueVal);
				}

				for (const [key, value] of Object.entries(filtersVal)) {
					if (value) {
						params.set(key, value);
					}
				}

				try {
					const result = await listWebsiteTokens(params);
					if (result.success) {
						const { items, totalItems } = unwrapWebsiteTokensList(result);
						smartTable.setRows(items as unknown as Record<string, unknown>[]);
						smartTable.setPaginationMeta({
							totalItems,
							pagesCount: Math.max(1, Math.ceil(totalItems / pageSizeVal)),
							currentPage: pageVal,
							pageSize: pageSizeVal
						});
					} else {
						toast.error('Failed to fetch tokens');
						smartTable.setRows([]);
						smartTable.setPaginationMeta({ totalItems: 0, pagesCount: 1 });
					}
				} catch {
					toast.error('An error occurred while fetching tokens');
					smartTable.setRows([]);
				}
			},
			'Fetching website tokens'
		);
	}

	function getExpirationDate(): string | null {
		if (expirationOption === 'never') {
			return null;
		}
		if (expirationOption === 'custom') {
			return customExpirationDate ? new SvelteDate(customExpirationDate).toISOString() : null;
		}

		const now = new SvelteDate();
		switch (expirationOption) {
			case '30d':
				now.setDate(now.getDate() + 30);
				break;
			case '90d':
				now.setDate(now.getDate() + 90);
				break;
			case '1y':
				now.setFullYear(now.getFullYear() + 1);
				break;
		}
		return now.toISOString();
	}

	function togglePermission(permissionId: string) {
		if (selectedPermissions.includes(permissionId)) {
			selectedPermissions = selectedPermissions.filter((id) => id !== permissionId);
		} else {
			selectedPermissions = [...selectedPermissions, permissionId];
		}
	}

	async function generateToken() {
		const currentNewTokenName = newTokenName;
		if (!currentNewTokenName) {
			toast.error('Please enter a name for the token.');
			return;
		}

		try {
			const response = await createWebsiteToken({
				name: currentNewTokenName,
				permissions: selectedPermissions,
				expiresAt: getExpirationDate(),
				tenantId: tenantScope === 'global' ? null : undefined
			});

			if (response.success) {
				await fetchTokens({ bypassCache: true });
				toast.success(`Token generated for ${currentNewTokenName}`);
				newTokenName = '';
				selectedPermissions = [];
				expirationOption = '90d';
				tenantScope = 'current';
			} else if (response.code === 'HTTP_409' || /exist/i.test(response.message || '')) {
				toast.error('A token with this name already exists');
			} else {
				toast.error(response.message || 'Failed to generate token');
			}
		} catch {
			toast.error('An error occurred while generating the token');
		}
	}

	async function deleteToken(id: string, name: string) {
		showConfirm({
			title: 'Delete Token',
			body: `Are you sure you want to delete the token "${name}"? This action cannot be undone.`,
			onConfirm: async () => {
				try {
					const response = await deleteWebsiteTokenById(id);
					if (response.success) {
						await fetchTokens({ bypassCache: true });
						toast.success('Token deleted.');
					} else {
						toast.error(response.message || 'Failed to delete token');
					}
				} catch {
					toast.error('An error occurred while deleting the token');
				}
			}
		});
	}

	async function bulkDeleteTokens() {
		const ids = smartTable.getSelectedIds();
		if (ids.length === 0) return;

		showConfirm({
			title: 'Bulk Delete Tokens',
			body: `Are you sure you want to delete ${ids.length} selected tokens? This action cannot be undone.`,
			onConfirm: async () => {
				await globalLoadingStore.withLoading(
					loadingOperations.tokenGeneration,
					async () => {
						try {
							const { successCount } = await apiBulkDeleteWebsiteTokens(ids.map(String));
							if (successCount > 0) {
								toast.success(`${successCount} tokens deleted.`);
								smartTable.clearSelection();
								await fetchTokens({ bypassCache: true });
							} else {
								toast.error('Failed to delete selected tokens');
							}
						} catch {
							toast.error('An error occurred during bulk deletion');
						}
					},
					'Deleting multiple tokens'
				);
			}
		});
	}

	function toggleTokenSelection(id: string) {
		smartTable.toggleSelect(id);
	}

	function toggleAllTokens() {
		smartTable.setSelectAll(!smartTable.allSelected);
	}

	// Search / column filters → reset page + refetch (sort/page go through smartTable.onQueryChange).
	// All writes untracked so setPaginationMeta / setRows cannot re-enter this effect (effect_update_depth).
	let tokensFetchGen = 0;
	$effect(() => {
		void globalSearchValue;
		void filters;
		const gen = ++tokensFetchGen;
		untrack(() => {
			smartTable.setPaginationMeta({ currentPage: 1 });
			// Debounce re-entry if parent re-renders permissions mid-fetch
			queueMicrotask(() => {
				if (gen !== tokensFetchGen) return;
				fetchTokens().catch(() => {});
			});
		});
	});

	// Density / columns: write only when values change — avoid infinite setColumns loops
	let lastDensitySync = '';
	let lastColumnsSync = '';
	$effect(() => {
		const nextDensity = density;
		const colKey = displayTableHeaders.map((h) => `${h.key}:${h.visible ? 1 : 0}`).join('|');
		untrack(() => {
			if (nextDensity !== lastDensitySync) {
				lastDensitySync = nextDensity;
				smartTable.setDensity(nextDensity);
			}
			if (colKey !== lastColumnsSync) {
				lastColumnsSync = colKey;
				smartTable.setColumns(
					displayTableHeaders.map((h) => ({
						key: h.key,
						label: h.label,
						sortable: true,
						visible: h.visible
					}))
				);
			}
		});
	});
</script>

<div class="space-y-4" data-testid="website-tokens-panel">
	<h3 class="mb-2 text-center text-xl font-bold" data-testid="website-tokens-title">
		{tokens_heading()}
	</h3>
	<p class="mb-4 justify-center text-center text-sm text-(--admin-text-muted)">
		{tokens_intro()}
	</p>

	<AdminCard class="mb-4 border border-(--admin-border-default)">
		<div class="p-2 space-y-2">
			<h4
				class="h4 mb-2 font-bold text-tertiary-600 dark:text-primary-400"
				data-testid="website-tokens-generate"
			>
				{tokens_generate_heading()}
			</h4>

			<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
				<Input placeholder={tokens_name_placeholder()} bind:value={newTokenName}>
					{#snippet labelSnippet()}
						<div class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)">
							<span>Token Name</span>
							<Tooltip
								title="Descriptive identifier for this website access token (e.g., Marketing Site, NextJS App)."
							>
								<HelpIcon ariaLabel="Token name information" />
							</Tooltip>
						</div>
					{/snippet}
				</Input>

				<div class="flex flex-col gap-2">
					<Select bind:value={tenantScope} options={tenantScopeOptions}>
						{#snippet labelSnippet()}
							<div class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)">
								<span>Tenant Scope</span>
								<Tooltip
									title="Scope token access to the current tenant or grant cross-tenant access if permitted."
								>
									<HelpIcon ariaLabel="Tenant scope information" />
								</Tooltip>
							</div>
						{/snippet}
					</Select>
					<Select bind:value={expirationOption} options={expirationOptions}>
						{#snippet labelSnippet()}
							<div class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)">
								<span>Expiration</span>
								<Tooltip
									title="Token lifetime validity duration after which API requests will be rejected."
								>
									<HelpIcon ariaLabel="Expiration duration information" />
								</Tooltip>
							</div>
						{/snippet}
					</Select>
					{#if expirationOption === 'custom'}
						<Input type="date" bind:value={customExpirationDate}>
							{#snippet labelSnippet()}
								<div
									class="flex items-center gap-1.5 text-sm font-semibold text-(--admin-text-body)"
								>
									<span>Custom Date</span>
									<Tooltip title="Specific future expiration date for this access token.">
										<HelpIcon ariaLabel="Custom expiration date information" />
									</Tooltip>
								</div>
							{/snippet}
						</Input>
					{/if}
				</div>
			</div>

			<div class="mt-4">
				<div class="mb-2 flex flex-wrap items-center justify-between gap-2">
					<div class="flex items-center gap-1.5">
						<h5 class="h5 text-tertiary-600 dark:text-primary-400 font-bold">
							{tokens_permissions()}
						</h5>
						<Tooltip
							title="Select permissions to grant to this website token. If none are selected, token defaults to read-only content access."
						>
							<HelpIcon ariaLabel="Permissions information" />
						</Tooltip>
					</div>
					<div class="flex items-center gap-2">
						<Input
							placeholder={tokens_search_placeholder()}
							bind:value={permissionSearchTerm}
							aria-label={tokens_search_aria()}
							class="max-w-xs"
						/>
						<Button variant="surface" onclick={toggleSelectAllPermissions}>
							{selectedPermissions.length === permissions.length ? 'Deselect All' : 'Select All'}
						</Button>
					</div>
				</div>
				<AdminCard
					class="max-h-60 overflow-y-auto p-4 border border-(--admin-border-default) bg-surface-500/10 dark:bg-surface-900/20"
					role="group"
					aria-labelledby="permissions-title"
				>
					<p id="permissions-title" class="text-sm text-(--admin-text-muted) mb-2">
						{tokens_permissions_hint_part1()}{' '}<strong>{tokens_read_only()}</strong>{' '}
						{tokens_permissions_hint_part2()}
					</p>

					{#if filteredAvailablePermissions.length > 0}
						<div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
							{#each filteredAvailablePermissions as permission (permission._id)}
								<div class="p-2 rounded hover:bg-surface-200 dark:hover:bg-surface-700">
									<Checkbox
										checked={selectedPermissions.includes(permission._id)}
										onchange={() => togglePermission(permission._id)}
										label={permission.name}
										description={permission.action}
									/>
								</div>
							{/each}
						</div>
					{:else}
						<div class="text-xs text-center p-4 italic text-(--admin-text-muted)">
							{tokens_no_permissions_match()}
						</div>
					{/if}
				</AdminCard>

				<div class="mt-4 flex justify-end">
					<Button variant="primary" onclick={generateToken} leadingIcon="mdi:key-plus">
						{tokens_generate()}
					</Button>
				</div>
			</div>
		</div>
	</AdminCard>

	<AdminCard
		class="my-2 flex h-full min-h-0 w-full flex-col border border-(--admin-border-default) "
	>
		<div class="p-2">
			<div class={SMART_TABLE_TOOLBAR}>
				<div class="flex items-center gap-2">
					<h4 class="h4 font-bold text-tertiary-600 dark:text-primary-400">{tokens_existing()}</h4>
					{#if smartTable.selectedCount > 0}
						<Button variant="error" onclick={bulkDeleteTokens} size="sm">
							{tokens_delete_selected({ count: smartTable.selectedCount })}
						</Button>
					{/if}
				</div>
				<div class="order-3 flex flex-wrap items-center gap-2 sm:order-2">
					<TableFilter
						bind:globalSearchValue
						bind:searchShow
						bind:filterShow
						bind:columnShow
						bind:density
					/>
					<SmartTableSavedViewsMenu
						scope={viewsScope}
						getSnapshot={getSavedViewSnapshot}
						onApply={applySavedView}
					/>
				</div>
			</div>
		</div>

		{#if columnShow}
			<div class={SMART_TABLE_COLUMN_MANAGER}>
				<div class="text-sm text-(--admin-text-muted)">
					{tokens_drag_hint()}
				</div>
				<div class="my-2 flex w-full items-center justify-center gap-1">
					<Checkbox bind:checked={selectAllColumns} onchange={handleCheckboxChange} label="All" />

					<!-- Droppable only on items (v0.7.0) — nested section+item droppables cause callback ambiguity -->
					<section
						class="flex flex-wrap justify-center gap-1 rounded p-2"
						role="list"
						aria-label={tokens_drag_columns_aria()}
					>
						{#each displayTableHeaders as header (header.id)}
							<div
								animate:flip={{ duration: 300 }}
								{@attach attachDraggable(() => ({
									container: 'columns',
									dragData: header,
									keyboard: true,
									handle: '.column-drag-handle'
								}))}
								{@attach attachDroppable(() => ({
									container: 'columns',
									callbacks: {
										onDrop: (s) => handleColumnDrop(s as DragDropState<TableHeader>)
									},
									direction: 'horizontal' as const,
									attributes: { dragOverClass: 'ring-2 ring-primary-500 scale-105' }
								}))}
								data-header-id={header.id}
								role="listitem"
								class="inline-flex items-center rounded border transition-all {header.visible
									? 'bg-(--admin-bg-card) border-surface-500/30 dark:border-surface-600 text-(--admin-text-body)'
									: 'bg-surface-500/10 dark:bg-surface-900/50 border-dashed border-surface-500 dark:border-surface-600 text-(--admin-text-muted)'}"
							>
								<Button
									variant="transparent"
									type="button"
									size="sm"
									class="column-drag-handle h-8! w-8! cursor-grab p-0! text-(--admin-text-muted) hover:text-primary-500 active:cursor-grabbing dark:hover:text-primary-400"
									aria-label={`Drag to reorder column ${header.label}. Press Space to grab, arrows to move.`}
									title={common_drag_reorder()}
								>
									<iconify-icon icon="mdi:drag-vertical" width={18}></iconify-icon>
								</Button>

								<Button
									variant="transparent"
									type="button"
									size="sm"
									onclick={() => {
										displayTableHeaders = displayTableHeaders.map((h: TableHeader) =>
											h.id === header.id ? { ...h, visible: !h.visible } : h
										);
										selectAllColumns = displayTableHeaders.every((h: TableHeader) => h.visible);
									}}
									aria-label={`Toggle visibility of ${header.label} column`}
									class="h-auto! gap-1.5! py-1! ps-0! pe-2.5! text-xs! font-medium!"
								>
									{#if header.visible}
										<iconify-icon
											icon="fa:check"
											width={14}
											class="text-success-500"
										></iconify-icon>
									{:else}
										<iconify-icon
											icon="mdi:eye-off-outline"
											width={14}
											class="text-(--admin-text-muted)"
										></iconify-icon>
									{/if}
									<span class="capitalize">{header.label}</span>
								</Button>
							</div>
						{/each}
					</section>
				</div>
			</div>
		{/if}

		<SmartTableShell
			empty={tokens.length === 0}
			emptyTitle={tokens_empty_title()}
			emptyDescription="Generate a token above to allow external sites to access your content."
			emptyIcon="mdi:key-outline"
			showPagination={tokens.length > 0}
			{currentPage}
			{rowsPerPage}
			{pagesCount}
			{totalItems}
			onUpdatePage={(page: number) => smartTable.setPage(page)}
			onUpdateRowsPerPage={(rows: number) => smartTable.setPageSize(rows)}
		>
			<table class={SMART_TABLE}>
				<thead class={SMART_TABLE_THEAD}>
					{#if filterShow}
						<tr class="border-b border-(--admin-border-default)">
							<th class={SMART_TABLE_TH}></th>
							{#each
								displayTableHeaders.filter(
									(header: TableHeader) => header.visible
								) as header (header.id)
							}
								<th class={SMART_TABLE_TH}>
									<Input
										placeholder={`Filter by ${header.label}...`}
										oninput={(e) =>
											handleInputChange((e.target as HTMLInputElement).value, header.key)
										}
										aria-label={`Filter by ${header.label}`}
									/>
								</th>
							{/each}
							<th class={SMART_TABLE_TH}></th>
						</tr>
					{/if}
					<tr
						class="border-b border-surface-500/30 text-xs uppercase tracking-wide dark:border-surface-600"
					>
						<th class="{SMART_TABLE_TH} {pinCellClass('start')} w-10">
							<Checkbox
								checked={smartTable.allSelected}
								onchange={toggleAllTokens}
								label="Select all tokens"
								class="[&_label:last-of-type]:sr-only"
							/>
						</th>
						{#each displayTableHeaders.filter((h: TableHeader) => h.visible) as header (header.id)}
							<th
								class="{SMART_TABLE_TH} relative cursor-pointer"
								style={smartTable.getColumnWidthStyle(header.key)}
								aria-sort={
									sorting.sortedBy === header.key
										? sorting.isSorted === 1
											? 'ascending'
											: 'descending'
										: 'none'
								}
							>
								<Button
									variant="transparent"
									type="button"
									class="h-auto! w-full justify-center! p-0! text-xs! font-bold text-tertiary-600 dark:text-primary-400"
									onclick={() => smartTable.setSort(header.key)}
									aria-label={`Sort by ${header.label}`}
								>
									{header.label}
									{#if sorting.sortedBy === header.key && sorting.isSorted !== 0}
										<iconify-icon
											icon={
												sorting.isSorted === 1
													? 'material-symbols:arrow-upward-rounded'
													: 'material-symbols:arrow-downward-rounded'
											}
											width={22}
											class="ms-1 origin-center duration-300 ease-in-out"
											aria-hidden="true"
										></iconify-icon>
									{/if}
								</Button>
								<ColumnResizeHandle columnKey={header.key} onResize={smartTable.setColumnWidth} />
							</th>
						{/each}
						<th class="{SMART_TABLE_TH} {pinCellClass('end')}" scope="col">{tokens_action()}</th>
					</tr>
				</thead>
				<tbody class="divide-y divide-surface-200/30 dark:divide-surface-700/30">
					{#each tokens as token (token._id)}
						<tr
							class="text-(--admin-text-body) {smartTable.isSelected(token._id)
								? SMART_TABLE_ROW_SELECTED
								: SMART_TABLE_ROW_HOVER}"
						>
							<td class="{SMART_TABLE_TD} {pinCellClass('start')}">
								<Checkbox
									checked={smartTable.isSelected(token._id)}
									onchange={() => toggleTokenSelection(token._id)}
									label={`Select token ${token.name}`}
									class="[&_label:last-of-type]:sr-only"
								/>
							</td>
							{#each
								displayTableHeaders.filter((h: TableHeader) => h.visible) as header (header.id)
							}
								<td class={SMART_TABLE_TD} style={smartTable.getColumnWidthStyle(header.key)}>
									{#if header.key === 'token'}
										{const tokenText = $derived(
											typeof token.token === 'string' && token.token.length > 0 ? token.token : null
										)}
										<div class="flex items-center gap-2">
											<code class="bg-(--admin-bg-card) px-2 py-1 rounded">
												{#if tokenText}
													{showSecretMap[token._id]
														? tokenText
														: `${tokenText.slice(0, 4)}••••••••${tokenText.slice(-4)}`}
												{:else}
													<!-- copy:ignore -->
													<span
														aria-label="Token secret unavailable"
														class="text-(--admin-text-muted)"
													>
														••••••••••••
													</span>
												{/if}
											</code>
											{#if tokenText}
												<div class="flex gap-1" aria-live="polite">
													<Button
														variant="surface"
														onclick={() => (showSecretMap[token._id] = !showSecretMap[token._id])}
														aria-label={showSecretMap[token._id] ? 'Hide token' : 'Show token'}
														class="p-0! min-w-0"
													>
														<iconify-icon
															icon={
																showSecretMap[token._id] ? 'mdi:eye-off-outline' : 'mdi:eye-outline'
															}
															width={20}
														></iconify-icon>
													</Button>
													<Button
														variant="surface"
														onclick={async () => {
															await navigator.clipboard.writeText(tokenText);
															toast.success('Token copied to clipboard');
														}}
														aria-label={tokens_copy_aria()}
														class="p-0! min-w-0"
													>
														<iconify-icon icon="mdi:clipboard-outline" width={20}></iconify-icon>
													</Button>
												</div>
											{/if}
										</div>
									{:else if header.key === 'createdAt'}
										{formatDate(token.createdAt)}
									{:else if header.key === 'expiresAt'}
										{#if token.expiresAt}
											{const daysLeft = $derived(
												Math.ceil(
													(new Date(token.expiresAt).getTime() - Date.now()) / (1000 * 60 * 60 * 24)
												)
											)}
											<span
												class={
													daysLeft < 7 && daysLeft > 0
														? 'text-warning-900 dark:text-warning-400 font-bold'
														: daysLeft <= 0
															? 'text-error-500 font-bold'
															: ''
												}
											>
												{formatDate(token.expiresAt)}
												{#if daysLeft < 0}
													{tokens_expired()}
												{/if}
											</span>
										{:else}
											<span class="text-(--admin-text-muted)">{tokens_never()}</span>
										{/if}
									{:else if header.key === 'tenantId'}
										{#if token.tenantId}
											<span class="text-xs">{tokens_current_tenant()}</span>
										{:else}
											<Badge variant="secondary" class="text-xs">{tokens_global()}</Badge>
										{/if}
									{:else if header.key === 'createdBy'}
										{userMap.get(token.createdBy as DatabaseId) || token.createdBy}
									{:else}
										{token[header.key as keyof WebsiteToken]}
									{/if}
								</td>
							{/each}
							<td class="{SMART_TABLE_TD} {pinCellClass('end')}">
								<Button
									variant="error"
									onclick={() => deleteToken(token._id, token.name)}
									size="sm"
								>
									Delete
								</Button>
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</SmartTableShell>
	</AdminCard>
</div>
