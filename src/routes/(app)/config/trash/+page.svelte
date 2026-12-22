<!--
@file src/routes/(app)/config/trash/+page.svelte
@component Global trash bin — browse and restore soft-deleted content.

### Features:
- Admin-only page gate
- SmartTableShell adoption: consistent table chrome, sorting, overflow, token-compliant empty/loading states
- showConfirm before restore
- Mutations via trash-api → fetchApi (CSRF automatic)
- Control-risk data-testids for E2E
-->
<script lang="ts">
	import { untrack } from 'svelte';
	import { adminFade } from '@utils/admin-transitions';
	import { useSelection } from '@utils/runes/use-selection.svelte';
	import { toast } from '@src/stores/toast.svelte';
	import { showConfirm } from '@utils/modal.svelte';
	import { formatDateTime } from '@utils/format-date';
	import { formatTrashActor } from '@utils/trash-item';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import SmartTableShell from '@components/ui/smart-table/smart-table-shell.svelte';
	import {
		SMART_TABLE,
		SMART_TABLE_ROW_HOVER,
		SMART_TABLE_TD,
		SMART_TABLE_TH,
		SMART_TABLE_THEAD
	} from '@components/ui/smart-table/chrome';
	import {
		button_refresh,
		button_retry,
		clear_search,
		common_error,
		settings_no_matches,
		settings_no_results,
		table_search_aria,
		table_search_placeholder,
		trash_aria_refresh,
		trash_aria_restore,
		trash_empty_description,
		trash_empty_title,
		trash_load_failed,
		trash_page_title,
		trash_restore_button,
		trash_restore_confirm_body,
		trash_restore_confirm_title,
		trash_restore_failed,
		trash_restore_success,
		trash_th_actions,
		trash_th_collection,
		trash_th_content,
		trash_th_deleted_at,
		trash_th_deleted_by
	} from '@src/paraglide/messages';
	import { listTrash, restoreTrashItem, unwrapTrashList, type TrashItem } from './trash-api';

	type SortField = 'content' | 'collection' | 'deletedAt' | 'deletedBy';
	type SortOrder = 'asc' | 'desc';

	let { data } = $props();

	let trashedItems = $state<TrashItem[]>(untrack(() => data.items));
	// Id → display name resolved server-side; refreshed rows reuse the map and fall
	// back to the raw id until the next load.
	const actorNames = $derived((data.actorNames ?? {}) as Record<string, string>);
	let isLoading = $state(false);
	let loadError = $state<string | null>(null);
	let restoringId = $state<string | null>(null);
	let searchQuery = $state('');
	let sortField = $state<SortField>('deletedAt');
	let sortOrder = $state<SortOrder>('desc');
	let isBulkRestoring = $state(false);

	const hasActiveSearch = $derived(searchQuery.trim().length > 0);

	function toggleSort(field: SortField) {
		if (sortField === field) {
			sortOrder = sortOrder === 'asc' ? 'desc' : 'asc';
		} else {
			sortField = field;
			sortOrder = field === 'deletedAt' ? 'desc' : 'asc';
		}
	}

	const filteredItems = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return trashedItems;
		return trashedItems.filter((item) => {
			const title = (item.title || item.name || item._id || '').toLowerCase();
			const id = (item._id || '').toLowerCase();
			const collection = (item.collectionName || item.collectionId || '').toLowerCase();
			const actor = formatTrashActor(
				item.deletedBy,
				actorNames[item.deletedBy ?? '']
			).toLowerCase();
			return title.includes(q) || id.includes(q) || collection.includes(q) || actor.includes(q);
		});
	});

	const sortedItems = $derived.by(() => {
		const items = [...filteredItems];
		items.sort((a, b) => {
			let cmp = 0;
			switch (sortField) {
				case 'content': {
					const aVal = a.title || a.name || a._id;
					const bVal = b.title || b.name || b._id;
					cmp = aVal.localeCompare(bVal);
					break;
				}
				case 'collection': {
					const aVal = a.collectionName || a.collectionId;
					const bVal = b.collectionName || b.collectionId;
					cmp = aVal.localeCompare(bVal);
					break;
				}
				case 'deletedAt': {
					const aTime = a.deletedAt ? new Date(a.deletedAt).getTime() : 0;
					const bTime = b.deletedAt ? new Date(b.deletedAt).getTime() : 0;
					cmp = aTime - bTime;
					break;
				}
				case 'deletedBy': {
					const aVal = formatTrashActor(a.deletedBy, actorNames[a.deletedBy ?? '']);
					const bVal = formatTrashActor(b.deletedBy, actorNames[b.deletedBy ?? '']);
					cmp = aVal.localeCompare(bVal);
					break;
				}
			}
			return sortOrder === 'asc' ? cmp : -cmp;
		});
		return items;
	});

	const selection = useSelection(() => sortedItems.map((item) => item._id));
	const allSelected = $derived(
		sortedItems.length > 0 && sortedItems.every((item) => selection.has(item._id))
	);
	const someSelected = $derived(selection.count > 0 && !allSelected);

	function toggleSelectAll() {
		if (allSelected) {
			selection.clear();
		} else {
			selection.selectAll();
		}
	}

	async function loadTrash() {
		isLoading = true;
		loadError = null;
		try {
			const response = await listTrash();
			if (response.success) {
				trashedItems = unwrapTrashList(response);
				selection.clear();
			} else {
				const message = response.message || trash_load_failed();
				loadError = message;
				toast.error(message);
			}
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : trash_load_failed();
			loadError = message;
			toast.error(message);
		} finally {
			isLoading = false;
		}
	}

	function restoreItem(collectionId: string, entryId: string, label: string) {
		if (restoringId || isBulkRestoring) return;
		showConfirm({
			title: trash_restore_confirm_title(),
			body: trash_restore_confirm_body({ label }),
			onConfirm: async () => {
				restoringId = entryId;
				try {
					const response = await restoreTrashItem(collectionId, entryId);

					if (response.success) {
						toast.success(trash_restore_success());
						await loadTrash();
					} else {
						toast.error(response.message || trash_restore_failed());
					}
				} catch (error: unknown) {
					toast.error(error instanceof Error ? error.message : trash_restore_failed());
				} finally {
					restoringId = null;
				}
			}
		});
	}

	function restoreSelected() {
		if (restoringId || isBulkRestoring || selection.count === 0) return;
		const targets = sortedItems.filter((item) => selection.has(item._id));
		if (targets.length === 0) return;
		showConfirm({
			title: trash_restore_confirm_title(),
			body: trash_restore_confirm_body({ label: `${targets.length}` }),
			onConfirm: async () => {
				isBulkRestoring = true;
				try {
					let restored = 0;
					for (const item of targets) {
						const res = await restoreTrashItem(item.collectionId, item._id);
						if (res.success) restored++;
					}
					if (restored > 0) {
						toast.success(trash_restore_success());
					} else {
						toast.error(trash_restore_failed());
					}
					await loadTrash();
				} catch (error: unknown) {
					toast.error(error instanceof Error ? error.message : trash_restore_failed());
				} finally {
					isBulkRestoring = false;
				}
			}
		});
	}
</script>

<AdminPageShell
	title={trash_page_title()}
	icon="mdi:trash-can-outline"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
>
	<div data-testid="trash-page" class="flex min-h-0 flex-1 flex-col -mt-1 sm:mt-0">
		<div class="min-h-0 flex-1 overflow-y-auto pb-4 pe-0.5">
			{#if isLoading}
				<div data-testid="trash-loading" class="contents">
					<AdminCard class="my-2 flex h-64 min-h-0 w-full flex-col sm:my-3">
						<SmartTableShell loading={true} />
					</AdminCard>
				</div>
			{:else if loadError}
				<AdminCard
					class="my-2 flex flex-col items-center justify-center gap-3 border border-error-500/30 bg-error-500/10 p-6 text-center sm:my-3 dark:border-error-500/40 dark:bg-error-900/20"
					data-testid="trash-error"
					role="alert"
				>
					<iconify-icon
						icon="mdi:alert-circle-outline"
						width="32"
						class="text-error-600 dark:text-error-400"
						aria-hidden="true"
					></iconify-icon>
					<div class="space-y-1">
						<h3 class="text-base font-semibold text-error-600 dark:text-error-400">
							{common_error()}
						</h3>
						<p class="max-w-md text-sm text-error-600 dark:text-error-400">{loadError}</p>
					</div>
					<Button
						variant="tertiary"
						size="sm"
						leadingIcon="mdi:refresh"
						onclick={loadTrash}
						data-testid="trash-error-retry"
					>
						{button_retry()}
					</Button>
				</AdminCard>
			{:else}
				<div in:adminFade class="flex min-h-0 flex-1 flex-col">
					<AdminCard
						class="my-2 flex h-full min-h-0 w-full flex-col sm:my-3"
						data-testid="trash-table"
					>
						<SmartTableShell
							empty={sortedItems.length === 0}
							emptyTitle={hasActiveSearch ? settings_no_results() : trash_empty_title()}
							emptyDescription={hasActiveSearch ? settings_no_matches() : trash_empty_description()}
							emptyIcon={hasActiveSearch ? 'mdi:magnify-remove-outline' : 'mdi:trash-can-outline'}
							showPagination={false}
						>
							{#snippet toolbar()}
								{#if trashedItems.length > 0 || hasActiveSearch}
									<div class="flex w-full flex-wrap items-center justify-between gap-2 px-3">
										<div class="w-full sm:max-w-xs">
											<Input
												bind:value={searchQuery}
												type="search"
												inputClass="h-8 text-sm"
												placeholder={table_search_placeholder()}
												aria-label={table_search_aria()}
												data-testid="trash-search"
											/>
										</div>
										<div class="flex items-center gap-2">
											{#if selection.count > 0}
												<Badge
													preset="tonal"
													color="primary"
													size="sm"
													data-testid="trash-selected-count"
												>
													{selection.count}
												</Badge>
												<Button
													variant="tertiary"
													size="sm"
													leadingIcon="mdi:restore"
													loading={isBulkRestoring}
													disabled={restoringId !== null}
													onclick={restoreSelected}
													data-testid="trash-restore-selected"
												>
													{trash_restore_button()}
												</Button>
												<Button
													variant="ghost"
													size="sm"
													onclick={() => selection.clear()}
													data-testid="trash-clear-selection"
													aria-label={clear_search()}
												>
													<iconify-icon
														icon="mdi:close"
														width="16"
														aria-hidden="true"
													></iconify-icon>
												</Button>
											{/if}
											<Badge preset="tonal" color="surface" size="sm" data-testid="trash-count">
												{hasActiveSearch
													? `${sortedItems.length} / ${trashedItems.length}`
													: trashedItems.length}
											</Badge>
											{#if hasActiveSearch}
												<Button
													variant="ghost"
													size="sm"
													onclick={() => (searchQuery = '')}
													data-testid="trash-clear-search"
												>
													{clear_search()}
												</Button>
											{/if}
										</div>
									</div>
								{/if}
							{/snippet}

							{#snippet emptyAction()}
								<div data-testid="trash-empty" class="flex items-center justify-center gap-2">
									{#if hasActiveSearch}
										<Button
											variant="tertiary"
											size="sm"
											leadingIcon="mdi:close-circle-outline"
											onclick={() => (searchQuery = '')}
											data-testid="trash-empty-clear-search"
										>
											{clear_search()}
										</Button>
									{:else}
										<Button
											variant="ghost"
											size="sm"
											leadingIcon="mdi:refresh"
											onclick={loadTrash}
											disabled={isLoading}
										>
											{button_refresh()}
										</Button>
									{/if}
								</div>
							{/snippet}

							<table class={SMART_TABLE}>
								<thead class={SMART_TABLE_THEAD}>
									<tr
										class="border-b border-surface-500/30 text-xs uppercase tracking-wide dark:border-surface-600"
									>
										<th class="{SMART_TABLE_TH} w-10 text-center">
											<input
												type="checkbox"
												class="size-4 rounded border-surface-500/40 accent-primary-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												checked={allSelected}
												indeterminate={someSelected}
												onchange={toggleSelectAll}
												aria-label={trash_th_content()}
												data-testid="trash-select-all"
											/>
										</th>
										<th
											class="{SMART_TABLE_TH} text-center"
											aria-sort={
												sortField === 'content'
													? sortOrder === 'asc'
														? 'ascending'
														: 'descending'
													: 'none'
											}
										>
											<button
												type="button"
												class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												onclick={() => toggleSort('content')}
											>
												{trash_th_content()}
												{#if sortField === 'content'}
													<iconify-icon
														icon={sortOrder === 'asc' ? 'mdi:arrow-up' : 'mdi:arrow-down'}
														class="text-tertiary-600 dark:text-primary-400"
														aria-hidden="true"
													></iconify-icon>
												{/if}
											</button>
										</th>
										<th
											class="{SMART_TABLE_TH} text-center"
											aria-sort={
												sortField === 'collection'
													? sortOrder === 'asc'
														? 'ascending'
														: 'descending'
													: 'none'
											}
										>
											<button
												type="button"
												class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												onclick={() => toggleSort('collection')}
											>
												{trash_th_collection()}
												{#if sortField === 'collection'}
													<iconify-icon
														icon={sortOrder === 'asc' ? 'mdi:arrow-up' : 'mdi:arrow-down'}
														class="text-tertiary-600 dark:text-primary-400"
														aria-hidden="true"
													></iconify-icon>
												{/if}
											</button>
										</th>
										<th
											class="{SMART_TABLE_TH} text-center"
											aria-sort={
												sortField === 'deletedAt'
													? sortOrder === 'asc'
														? 'ascending'
														: 'descending'
													: 'none'
											}
										>
											<button
												type="button"
												class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												onclick={() => toggleSort('deletedAt')}
											>
												{trash_th_deleted_at()}
												{#if sortField === 'deletedAt'}
													<iconify-icon
														icon={sortOrder === 'asc' ? 'mdi:arrow-up' : 'mdi:arrow-down'}
														class="text-tertiary-600 dark:text-primary-400"
														aria-hidden="true"
													></iconify-icon>
												{/if}
											</button>
										</th>
										<th
											class="{SMART_TABLE_TH} text-center"
											aria-sort={
												sortField === 'deletedBy'
													? sortOrder === 'asc'
														? 'ascending'
														: 'descending'
													: 'none'
											}
										>
											<button
												type="button"
												class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												onclick={() => toggleSort('deletedBy')}
											>
												{trash_th_deleted_by()}
												{#if sortField === 'deletedBy'}
													<iconify-icon
														icon={sortOrder === 'asc' ? 'mdi:arrow-up' : 'mdi:arrow-down'}
														class="text-tertiary-600 dark:text-primary-400"
														aria-hidden="true"
													></iconify-icon>
												{/if}
											</button>
										</th>
										<th class="{SMART_TABLE_TH} text-center">{trash_th_actions()}</th>
									</tr>
								</thead>
								<tbody class="divide-y divide-surface-200/30 dark:divide-surface-700/30">
									{#each sortedItems as item (item._id)}
										<tr class={SMART_TABLE_ROW_HOVER} data-testid={`trash-row-${item._id}`}>
											<td class="{SMART_TABLE_TD} w-10 text-center">
												<input
													type="checkbox"
													class="size-4 rounded border-surface-500/40 accent-primary-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
													checked={selection.has(item._id)}
													onclick={(e) => selection.toggle(item._id, { shiftKey: e.shiftKey })}
													aria-label={item.title || item.name || item._id}
													data-testid={`trash-select-${item._id}`}
												/>
											</td>
											<td class={SMART_TABLE_TD}>
												<span class="font-medium">{item.title || item.name || item._id}</span>
												<div class="text-xs opacity-50 font-mono">{item._id}</div>
											</td>
											<td class={SMART_TABLE_TD}>
												<Badge preset="tonal" color="secondary">{item.collectionName}</Badge>
											</td>
											<td class={SMART_TABLE_TD}>
												{formatDateTime(item.deletedAt, data.systemLanguage, undefined, '—')}
											</td>
											<td class={SMART_TABLE_TD}>
												{formatTrashActor(item.deletedBy, actorNames[item.deletedBy ?? ''])}
											</td>
											<td class={SMART_TABLE_TD}>
												<div class="flex items-center justify-center">
													<Button
														variant="tertiary"
														onclick={() =>
															restoreItem(
																item.collectionId,
																item._id,
																item.title || item.name || item._id
															)
														}
														loading={restoringId === item._id}
														disabled={restoringId !== null}
														size="sm"
														leadingIcon="mdi:restore"
														data-testid="trash-restore"
														aria-label={trash_aria_restore()}
													>
														{trash_restore_button()}
													</Button>
												</div>
											</td>
										</tr>
									{/each}
								</tbody>
							</table>
						</SmartTableShell>
					</AdminCard>
				</div>
			{/if}
		</div>
	</div>

	<StickyActions>
		<div class="flex w-full items-center justify-center sm:justify-end">
			<Button
				variant="ghost"
				size="sm"
				onclick={loadTrash}
				disabled={isLoading}
				leadingIcon="mdi:refresh"
				data-testid="trash-refresh"
				aria-label={trash_aria_refresh()}
				class="h-9 w-full sm:h-10 sm:w-auto sm:px-4"
			>
				{button_refresh()}
			</Button>
		</div>
	</StickyActions>
</AdminPageShell>
