<!--
@file src/routes/(app)/config/webhooks/logs/+page.svelte
@component UI for monitoring Webhook delivery logs and the Dead-Letter Queue (DLQ).

### Features:
- SmartTableShell adoption: consistent table chrome, interactive column sorting, client pagination, token-compliant empty/loading states
- DLQ manual retry for failed webhook deliveries
- Preserves all test IDs (filter, refresh, loading, empty, error, table)
- Filter by delivery status
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { adminFade } from '@utils/admin-transitions';
	import { fetchApi } from '@utils/http-client';
	import { toast } from '@src/stores/toast.svelte';
	import { formatDisplayDate } from '@utils/date';
	import type { WebhookDeliveryLog } from '@src/services/background/webhook-service';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import Select from '@components/ui/select.svelte';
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
		collection_status,
		common_error,
		queue_clear_filter,
		settings_no_matches,
		settings_no_results,
		table_search_aria,
		table_search_placeholder,
		trash_th_actions,
		webhooks_logs_attempts,
		webhooks_logs_failed_dlq,
		webhooks_logs_last_attempt,
		webhooks_logs_no_logs,
		webhooks_logs_no_logs_hint,
		webhooks_logs_retry_now,
		webhooks_logs_retrying,
		webhooks_logs_success,
		webhooks_logs_title,
		webhooks_logs_webhook_event
	} from '@src/paraglide/messages';

	type SortField = 'webhook' | 'status' | 'attempts' | 'updatedAt' | 'lastError';
	type SortOrder = 'asc' | 'desc';

	let logs = $state<WebhookDeliveryLog[]>([]);
	let isLoading = $state(true);
	let loadError = $state<string | null>(null);
	let filterStatus = $state('');
	let searchQuery = $state('');
	let retryingJobId = $state<string | null>(null);

	let sortField = $state<SortField>('updatedAt');
	let sortOrder = $state<SortOrder>('desc');

	let currentPage = $state(1);
	let rowsPerPage = $state(10);

	const hasActiveSearch = $derived(searchQuery.trim().length > 0);
	const hasActiveFilters = $derived(Boolean(filterStatus) || hasActiveSearch);

	const statusOptions = [
		{ value: '', label: 'All Statuses' },
		{ value: 'completed', label: 'Success' },
		{ value: 'pending', label: 'Pending/Retrying' },
		{ value: 'failed', label: 'Failed (DLQ)' }
	];

	function toggleSort(field: SortField) {
		if (sortField === field) {
			sortOrder = sortOrder === 'asc' ? 'desc' : 'asc';
		} else {
			sortField = field;
			sortOrder = field === 'updatedAt' ? 'desc' : 'asc';
		}
	}

	const filteredLogs = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return logs;
		return logs.filter((log) => {
			const name = (log.webhookName || '').toLowerCase();
			const event = (log.event || '').toLowerCase();
			const status = (log.status || '').toLowerCase();
			const err = (log.lastError || '').toLowerCase();
			return name.includes(q) || event.includes(q) || status.includes(q) || err.includes(q);
		});
	});

	const sortedLogs = $derived.by(() => {
		const items = [...filteredLogs];
		items.sort((a, b) => {
			let cmp = 0;
			switch (sortField) {
				case 'webhook': {
					const aVal = `${a.webhookName} ${a.event}`;
					const bVal = `${b.webhookName} ${b.event}`;
					cmp = aVal.localeCompare(bVal);
					break;
				}
				case 'status': {
					cmp = (a.status || '').localeCompare(b.status || '');
					break;
				}
				case 'attempts': {
					cmp = (a.attempts ?? 0) - (b.attempts ?? 0);
					break;
				}
				case 'updatedAt': {
					const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
					const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
					cmp = aTime - bTime;
					break;
				}
				case 'lastError': {
					const aVal = a.lastError || '';
					const bVal = b.lastError || '';
					cmp = aVal.localeCompare(bVal);
					break;
				}
			}
			return sortOrder === 'asc' ? cmp : -cmp;
		});
		return items;
	});

	const pagesCount = $derived(Math.max(1, Math.ceil(sortedLogs.length / rowsPerPage)));
	const paginatedLogs = $derived.by(() => {
		const start = (currentPage - 1) * rowsPerPage;
		return sortedLogs.slice(start, start + rowsPerPage);
	});

	async function resetFilters() {
		const hadStatusFilter = Boolean(filterStatus);
		filterStatus = '';
		searchQuery = '';
		currentPage = 1;
		if (hadStatusFilter) {
			await loadLogs();
		}
	}

	async function loadLogs() {
		isLoading = true;
		loadError = null;
		currentPage = 1;
		try {
			const query = filterStatus ? `?status=${filterStatus}` : '';
			const response = await fetchApi<WebhookDeliveryLog[]>(`/api/webhooks/logs${query}`);
			if (response.success) {
				// An empty delivery log is a normal state (fresh install, quiet tenant) —
				// it must never surface as an error toast.
				logs = Array.isArray(response.data) ? response.data : [];
			} else {
				logs = [];
				loadError = response.message || 'Failed to load webhook logs';
				toast.error(loadError);
			}
		} catch (error: unknown) {
			logs = [];
			loadError = error instanceof Error ? error.message : 'Failed to load webhook logs';
			toast.error(loadError);
		} finally {
			isLoading = false;
		}
	}

	async function retryWebhook(jobId: string) {
		if (retryingJobId) return;
		retryingJobId = jobId;
		try {
			const response = await fetchApi(`/api/webhooks/logs/${jobId}/retry`, {
				method: 'POST'
			});

			if (response.success) {
				toast.success('Webhook delivery queued for retry');
				await loadLogs();
			} else {
				toast.error(response.message || 'Failed to retry webhook');
			}
		} catch (error: unknown) {
			toast.error(error instanceof Error ? error.message : 'Failed to retry webhook');
		} finally {
			retryingJobId = null;
		}
	}

	onMount(loadLogs);
</script>

<AdminPageShell
	title={webhooks_logs_title()}
	icon="mdi:webhook"
	showBackButton={true}
	backUrl="/config/webhooks"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
>
	<div data-testid="webhook-logs-page" class="flex min-h-0 flex-1 flex-col -mt-1 sm:mt-0">
		<div class="min-h-0 flex-1 overflow-y-auto pb-4 pe-0.5">
			{#if isLoading}
				<div data-testid="webhook-logs-loading" class="contents">
					<AdminCard class="my-2 flex h-64 min-h-0 w-full flex-col sm:my-3">
						<SmartTableShell loading={true} />
					</AdminCard>
				</div>
			{:else if loadError}
				<AdminCard
					class="my-2 flex flex-col items-center justify-center gap-3 border border-error-500/30 bg-error-500/10 p-6 text-center sm:my-3 dark:border-error-500/40 dark:bg-error-900/20"
					data-testid="webhook-logs-error"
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
						onclick={loadLogs}
						data-testid="webhook-logs-error-retry"
					>
						{button_retry()}
					</Button>
				</AdminCard>
			{:else}
				<div in:adminFade class="flex min-h-0 flex-1 flex-col">
					<AdminCard
						class="my-2 flex h-full min-h-0 w-full flex-col sm:my-3"
						data-testid="webhook-logs-table"
					>
						<SmartTableShell
							empty={sortedLogs.length === 0}
							emptyTitle={hasActiveFilters ? settings_no_results() : webhooks_logs_no_logs()}
							emptyDescription={
								hasActiveFilters ? settings_no_matches() : webhooks_logs_no_logs_hint()
							}
							emptyIcon={hasActiveFilters ? 'mdi:filter-off-outline' : 'mdi:webhook'}
							showPagination={sortedLogs.length > 0}
							bind:currentPage
							bind:rowsPerPage
							{pagesCount}
							totalItems={sortedLogs.length}
							rowsPerPageOptions={[10, 25, 50, 100]}
						>
							{#snippet toolbar()}
								{#if logs.length > 0 || hasActiveFilters}
									<div class="flex w-full flex-wrap items-center justify-between gap-2 px-3">
										<div class="w-full sm:max-w-xs">
											<Input
												bind:value={searchQuery}
												type="search"
												inputClass="h-8 text-sm"
												placeholder={table_search_placeholder()}
												aria-label={table_search_aria()}
												oninput={() => (currentPage = 1)}
												data-testid="webhook-logs-search"
											/>
										</div>
										<div class="flex items-center gap-2">
											<Badge
												preset="tonal"
												color="surface"
												size="sm"
												data-testid="webhook-logs-count"
											>
												{hasActiveSearch
													? `${sortedLogs.length} / ${logs.length}`
													: sortedLogs.length}
											</Badge>
											{#if hasActiveFilters}
												<Button
													variant="ghost"
													size="sm"
													onclick={resetFilters}
													data-testid="webhook-logs-clear-filters"
												>
													{filterStatus ? queue_clear_filter() : clear_search()}
												</Button>
											{/if}
										</div>
									</div>
								{/if}
							{/snippet}

							{#snippet emptyAction()}
								<div
									data-testid="webhook-logs-empty"
									class="flex items-center justify-center gap-2"
								>
									{#if hasActiveFilters}
										<Button
											variant="tertiary"
											size="sm"
											leadingIcon="mdi:filter-off-outline"
											onclick={resetFilters}
											data-testid="webhook-logs-empty-clear"
										>
											{filterStatus ? queue_clear_filter() : clear_search()}
										</Button>
									{:else}
										<Button
											variant="ghost"
											size="sm"
											leadingIcon="mdi:refresh"
											onclick={loadLogs}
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
										<th
											class="{SMART_TABLE_TH} text-center"
											aria-sort={
												sortField === 'webhook'
													? sortOrder === 'asc'
														? 'ascending'
														: 'descending'
													: 'none'
											}
										>
											<button
												type="button"
												class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												onclick={() => toggleSort('webhook')}
											>
												{webhooks_logs_webhook_event()}
												{#if sortField === 'webhook'}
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
												sortField === 'status'
													? sortOrder === 'asc'
														? 'ascending'
														: 'descending'
													: 'none'
											}
										>
											<button
												type="button"
												class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												onclick={() => toggleSort('status')}
											>
												{collection_status()}
												{#if sortField === 'status'}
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
												sortField === 'attempts'
													? sortOrder === 'asc'
														? 'ascending'
														: 'descending'
													: 'none'
											}
										>
											<button
												type="button"
												class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												onclick={() => toggleSort('attempts')}
											>
												{webhooks_logs_attempts()}
												{#if sortField === 'attempts'}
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
												sortField === 'updatedAt'
													? sortOrder === 'asc'
														? 'ascending'
														: 'descending'
													: 'none'
											}
										>
											<button
												type="button"
												class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												onclick={() => toggleSort('updatedAt')}
											>
												{webhooks_logs_last_attempt()}
												{#if sortField === 'updatedAt'}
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
												sortField === 'lastError'
													? sortOrder === 'asc'
														? 'ascending'
														: 'descending'
													: 'none'
											}
										>
											<button
												type="button"
												class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
												onclick={() => toggleSort('lastError')}
											>
												{common_error()}
												{#if sortField === 'lastError'}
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
									{#each paginatedLogs as log (log._id)}
										<tr class={SMART_TABLE_ROW_HOVER} data-testid={`webhook-log-row-${log._id}`}>
											<td class={SMART_TABLE_TD}>
												<div class="font-medium">{log.webhookName}</div>
												<Badge preset="tonal" color="surface" size="sm">{log.event}</Badge>
											</td>
											<td class={SMART_TABLE_TD}>
												{#if log.status === 'completed'}
													<Badge variant="success">{webhooks_logs_success()}</Badge>
												{:else if log.status === 'failed'}
													<Badge variant="error">{webhooks_logs_failed_dlq()}</Badge>
												{:else}
													<Badge variant="warning">{webhooks_logs_retrying()}</Badge>
												{/if}
											</td>
											<td class={SMART_TABLE_TD}>{log.attempts} / {log.maxAttempts || 5}</td>
											<td class={SMART_TABLE_TD}>{formatDisplayDate(log.updatedAt)}</td>
											<td
												class="{SMART_TABLE_TD} max-w-xs truncate font-mono text-xs text-error-600 dark:text-error-400"
											>
												{log.lastError || '-'}
											</td>
											<td class={SMART_TABLE_TD}>
												{#if log.status === 'failed'}
													<Button
														variant="primary"
														onclick={() => retryWebhook(log._id)}
														loading={retryingJobId === log._id}
														disabled={retryingJobId !== null}
														size="sm"
													>
														{webhooks_logs_retry_now()}
													</Button>
												{/if}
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
		<div class="flex w-full items-center justify-center gap-2 sm:justify-end">
			<div data-testid="webhook-logs-filter" class="flex-1 sm:flex-none">
				<Select
					bind:value={filterStatus}
					options={statusOptions}
					size="sm"
					class="w-full sm:min-w-44"
					onchange={() => loadLogs()}
				/>
			</div>
			<Button
				variant="ghost"
				size="sm"
				onclick={loadLogs}
				disabled={isLoading}
				leadingIcon="mdi:refresh"
				data-testid="webhook-logs-refresh"
				class="h-9 shrink-0 whitespace-nowrap sm:h-10 sm:px-4"
			>
				{button_refresh()}
			</Button>
		</div>
	</StickyActions>
</AdminPageShell>
