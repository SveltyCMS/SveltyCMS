<!--
@file src/routes/(app)/config/queue/+page.svelte
@description Queue Observability Dashboard UI.

### Features:
- SmartTableShell adoption: consistent table chrome, interactive column sorting, pagination, token-compliant empty states
- Stat counters with direct filter routing and tooltips
- Job details inspection modal with raw payload viewer
- Safe job deletion and retries with toast notifications
-->

<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import { navigateSafely } from '@utils/navigation';
	import { page } from '$app/state';
	import { clearCompleted, deleteJob, retryFailed, retryJob } from './queue.remote';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { showConfirm } from '@utils/modal.svelte';
	import { formatRelativeDate } from '@utils/date';
	import { adminFade } from '@utils/admin-transitions';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Modal from '@components/ui/modal.svelte';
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
		button_close,
		button_refresh,
		button_retry,
		queue_actions,
		queue_attempts,
		queue_clear_completed,
		queue_clear_filter,
		queue_completed,
		queue_completed_at,
		queue_created,
		queue_delete_aria,
		queue_delete_title,
		queue_details_aria,
		queue_details_title,
		queue_empty,
		queue_failed,
		queue_filter,
		queue_help_intro_part1,
		queue_help_intro_part2,
		queue_help_publish_scheduled,
		queue_help_row_details,
		queue_help_session_cleanup,
		queue_help_work_tasks,
		queue_how_it_works_title,
		queue_job_id,
		queue_last_error,
		queue_last_update,
		queue_next_run,
		queue_payload,
		queue_pending,
		queue_recent,
		queue_refresh_aria,
		queue_retry_title,
		queue_running,
		queue_status,
		queue_task_type,
		queue_tenant,
		queue_title,
		queue_total,
		queue_view_all_aria,
		queue_view_completed_aria,
		queue_view_failed_aria,
		queue_view_pending_aria,
		queue_view_running_aria
	} from '@src/paraglide/messages';

	let { data } = $props();

	interface QueueJob {
		_id: string;
		taskType: string;
		status: 'pending' | 'running' | 'completed' | 'failed';
		attempts: number;
		maxAttempts: number;
		nextRunAt?: string | Date | null;
		lastError?: string | null;
		createdAt?: string | Date;
		updatedAt?: string | Date;
		payload?: Record<string, unknown>;
		tenantId?: string | null;
	}

	let isRetrying = $state(false);
	let isRetryingFailed = $state(false);
	let isDeleting = $state(false);
	let isClearing = $state(false);
	let isRefreshing = $state(false);
	let detailsOpen = $state(false);
	let selectedJob = $state<QueueJob | null>(null);

	const activeStatusFilter = $derived(page.url.searchParams.get('status'));
	const hideRoutineActive = $derived(page.url.searchParams.get('hideRoutine') === 'true');
	const hasActiveFilter = $derived(Boolean(activeStatusFilter) || hideRoutineActive);
	const QUEUE_IDLE_EMPTY_DESC = 'Jobs appear here once a background task is queued.';
	const QUEUE_FILTERED_EMPTY_DESC =
		'No jobs match the active status or heartbeat filter. Clear filters to view all jobs.';

	function getResetFiltersUrl() {
		const params = new URLSearchParams(page.url.searchParams.toString());
		params.delete('status');
		params.delete('hideRoutine');
		params.set('offset', '0');
		return `?${params.toString()}`;
	}

	async function handleRefresh() {
		if (isRefreshing) return;
		isRefreshing = true;
		try {
			await refreshAll();
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message || String(e) : 'Failed to refresh queue.');
		} finally {
			isRefreshing = false;
		}
	}

	async function handleRetrySingleJob(jobId: string, closeDetailsOnSuccess = false) {
		if (isRetrying) return;
		isRetrying = true;
		try {
			const result = await retryJob(jobId);
			if (result.success) {
				toast.success('Job rescheduled.');
				if (closeDetailsOnSuccess) detailsOpen = false;
				await refreshAll();
			} else {
				toast.error('Failed to retry job.');
			}
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message || String(e) : 'Failed to retry job.');
		} finally {
			isRetrying = false;
		}
	}

	/** What each built-in handler actually does — shown in the row detail dialog. */
	const taskDescriptions: Record<string, string> = {
		'publish-scheduled':
			'Publishes entries whose scheduled time has passed, acting as the user who scheduled them. Runs every minute; a tick with nothing due still records a completed job.',
		'session-cleanup':
			'Deletes expired session and token rows, cleans rotated sessions and sweeps the in-memory session store. Runs every five minutes.',
		'process-media':
			'Builds the responsive image ladder (derivative sizes + placeholder) for one upload.',
		'webhook-delivery': 'Delivers one outbound webhook with retries and exponential backoff.',
		'import-data': 'Runs a queued content import (Smart Importer or content package).',
		'bulk-translate': 'Translates the selected entries in batches.'
	};

	function openDetails(job: QueueJob) {
		selectedJob = job;
		detailsOpen = true;
	}

	/** ISO fallback for the native `title` tooltip — locale-independent, so no hydration drift. */
	function isoTitle(value: string | Date | null | undefined): string | undefined {
		if (!value) return undefined;
		const date = typeof value === 'string' ? new Date(value) : value;
		return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
	}

	const pageSize = $derived(data.pagination.limit);
	const currentPage = $derived(Math.floor(data.pagination.offset / Math.max(1, pageSize)) + 1);
	const pagesCount = $derived(Math.max(1, Math.ceil(data.totalCount / Math.max(1, pageSize))));

	function confirmJobAction(
		title: string,
		body: string,
		setBusy: (v: boolean) => void,
		run: () => Promise<{ success?: boolean; count?: number }>,
		successMsg: (count?: number) => string,
		failMsg: string
	) {
		showConfirm({
			title,
			body,
			onConfirm: async () => {
				setBusy(true);
				try {
					const res = await run();
					if (res.success) {
						toast.success(successMsg(res.count));
						await refreshAll();
					} else toast.error(failMsg);
				} catch (e: unknown) {
					toast.error(e instanceof Error ? e.message || String(e) : failMsg);
				} finally {
					setBusy(false);
				}
			}
		});
	}

	const handleClearCompleted = () =>
		confirmJobAction(
			'Clear Completed Jobs',
			'Remove completed jobs from the queue history? Running and failed jobs are kept.',
			(v) => (isClearing = v),
			() => clearCompleted({}),
			() => 'Completed jobs cleared.',
			'Failed to clear completed jobs.'
		);

	const handleRetryFailed = () =>
		confirmJobAction(
			'Retry Failed Jobs',
			'Reset failed jobs to pending so workers retry them immediately?',
			(v) => (isRetryingFailed = v),
			() => retryFailed({}),
			(c) => `Re-queued ${c ?? 0} failed job(s).`,
			'Failed to retry failed jobs.'
		);

	const handleDeleteJob = (jobId: string) =>
		confirmJobAction(
			'Delete Job',
			'Are you sure you want to delete this job? This cannot be undone.',
			(v) => (isDeleting = v),
			() => deleteJob(jobId),
			() => 'Job deleted.',
			'Failed to delete job.'
		);

	const statusBadgeProps: Record<
		string,
		{ variant?: 'primary' | 'error'; preset?: 'tonal'; color?: string }
	> = {
		pending: { preset: 'tonal', color: 'surface' },
		running: { variant: 'primary' },
		completed: { variant: 'primary' },
		failed: { variant: 'error' }
	};

	const statusIcons: Record<string, string> = {
		pending: 'mdi:clock-outline',
		running: 'mdi:loading animate-spin',
		completed: 'mdi:check-circle-outline',
		failed: 'mdi:alert-circle-outline'
	};

	function formatDate(date: string | Date | null | undefined) {
		if (!date) return 'N/A';
		try {
			const d = typeof date === 'string' ? new Date(date) : date;
			return formatRelativeDate(d);
		} catch (_e) {
			return 'Invalid Date';
		}
	}

	/**
	 * `nextRunAt` only exists for pending/failed jobs. Finished jobs kept the
	 * timestamp of their last run, so the queue rendered "49 seconds ago" for
	 * work that will never run again — show the completion time instead.
	 */
	function nextRunLabel(job: QueueJob): string {
		if (job.status === 'completed') {
			return job.updatedAt
				? queue_completed_at({ when: formatDate(job.updatedAt) })
				: queue_completed();
		}
		return formatDate(job.nextRunAt);
	}

	function getPaginationUrl(offset: number) {
		const params = new URLSearchParams(page.url.searchParams.toString());
		params.set('offset', offset.toString());
		return `?${params.toString()}`;
	}

	function getFilterUrl(status: string | undefined = undefined) {
		const params = new URLSearchParams(page.url.searchParams.toString());
		if (status) {
			params.set('status', status);
		} else {
			params.delete('status');
		}
		params.set('offset', '0');
		return `?${params.toString()}`;
	}

	function getLimitUrl(limit: number) {
		const params = new URLSearchParams(page.url.searchParams.toString());
		params.set('limit', limit.toString());
		params.set('offset', '0');
		return `?${params.toString()}`;
	}

	function handleSort(column: string) {
		const currentSort = page.url.searchParams.get('sort') || 'createdAt';
		const currentOrder = page.url.searchParams.get('order') || 'desc';
		const params = new URLSearchParams(page.url.searchParams.toString());

		if (currentSort === column) {
			params.set('order', currentOrder === 'asc' ? 'desc' : 'asc');
		} else {
			params.set('sort', column);
			params.set('order', 'asc');
		}
		params.set('offset', '0');
		// URL-sync for sort/filter: replace the history entry instead of pushing one per
		// keystroke, and keep the scroll position (the table below must not jump).
		navigateSafely(`?${params.toString()}`, { replaceState: true });
	}

	function toggleHideRoutine() {
		const params = new URLSearchParams(page.url.searchParams.toString());
		const current = params.get('hideRoutine') === 'true';
		if (current) {
			params.delete('hideRoutine');
		} else {
			params.set('hideRoutine', 'true');
		}
		params.set('offset', '0');
		// URL-sync for sort/filter: replace the history entry instead of pushing one per
		// keystroke, and keep the scroll position (the table below must not jump).
		navigateSafely(`?${params.toString()}`, { replaceState: true });
	}
</script>

<AdminPageShell
	title={queue_title()}
	icon="mdi:tray-full"
	showBackButton={true}
	backUrl="/config"
	fullHeight
	flushContent={true}
	titleCompact={true}
>
	<div
		data-testid="queue-page"
		class="-mt-1 sm:mt-0 min-h-0 flex-1 overflow-y-auto space-y-2 sm:space-y-4 pb-4 pe-1.5 sm:pe-0.5"
	>
		<!-- First-run orientation: collapsed by default so mobile keeps stats & jobs visible. -->
		<details
			class="shrink-0 rounded border border-tertiary-500/30 bg-tertiary-500/10 p-2.5 sm:p-4 dark:border-primary-500/30 dark:bg-primary-500/10"
			data-testid="queue-how-it-works"
		>
			<summary
				class="cursor-pointer text-xs sm:text-sm font-semibold text-surface-900 dark:text-surface-100"
			>
				{queue_how_it_works_title()}
			</summary>
			<div class="mt-3 space-y-2 text-xs text-surface-600 dark:text-surface-400">
				<p>
					{queue_help_intro_part1()}{' '} <code class="font-mono" dir="ltr">svelty_jobs</code>{
						' '
					}{queue_help_intro_part2()}
				</p>
				<ul class="list-disc space-y-1 ps-5">
					<li>
						<code class="font-mono" dir="ltr">publish-scheduled</code>{
							' '
						}{queue_help_publish_scheduled()}
					</li>
					<li>
						<code class="font-mono" dir="ltr">session-cleanup</code>{
							' '
						}{queue_help_session_cleanup()}
					</li>
					<li>
						<code class="font-mono" dir="ltr">
							process-media · webhook-delivery · import-data · bulk-translate
						</code>{' '}{queue_help_work_tasks()}
					</li>
				</ul>
				<p>
					{queue_help_row_details()}
				</p>
			</div>
		</details>

		<div
			class="grid shrink-0 grid-cols-6 gap-1.5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-5"
			in:adminFade={{ delay: 100 }}
			data-testid="queue-stats"
		>
			<div class="relative block no-underline text-inherit w-full col-span-3 sm:col-span-1">
				<a
					aria-label={queue_view_all_aria()}
					href={getFilterUrl()}
					class="block no-underline text-inherit h-full"
					data-testid="queue-stat-total"
					data-preload="hover"
				>
					<AdminCard
						class="p-2.5 sm:p-4 border border-(--admin-border-default) bg-(--admin-bg-card,var(--color-surface-50)) dark:bg-surface-900/20 backdrop-blur-md shadow-xs hover:border-tertiary-500 dark:hover:border-primary-500 transition-colors h-full"
					>
						<div class="flex items-center gap-2 sm:gap-3">
							<div class="p-1.5 sm:p-2 rounded bg-surface-200 dark:bg-surface-700 shrink-0">
								<iconify-icon
									icon="mdi:format-list-bulleted"
									class="text-lg sm:text-2xl"
								></iconify-icon>
							</div>
							<div class="min-w-0">
								<p
									class="pe-5 text-[10px] sm:text-xs opacity-60 uppercase font-bold tracking-wider truncate"
								>
									{queue_total()}
								</p>
								<p class="text-lg sm:text-2xl font-bold" data-testid="queue-stat-total-value">
									{data.stats.total}
								</p>
							</div>
						</div>
					</AdminCard>
				</a>
				<div class="absolute top-2 inset-e-2 z-10">
					<Tooltip title="Total number of jobs registered in the queue across all statuses">
						<HelpIcon ariaLabel="Total jobs information" />
					</Tooltip>
				</div>
			</div>

			<div class="relative block no-underline text-inherit w-full col-span-3 sm:col-span-1">
				<a
					aria-label={queue_view_pending_aria()}
					href={getFilterUrl('pending')}
					class="block no-underline text-inherit h-full"
					data-testid="queue-stat-pending"
					data-preload="hover"
				>
					<AdminCard
						class="p-2.5 sm:p-4 border border-(--admin-border-default) bg-(--admin-bg-card,var(--color-surface-50)) dark:bg-surface-900/20 backdrop-blur-md shadow-xs hover:border-surface-500 transition-colors h-full"
					>
						<div class="flex items-center gap-2 sm:gap-3">
							<div
								class="p-1.5 sm:p-2 rounded bg-surface-500/10 text-surface-600 dark:text-surface-400 shrink-0"
							>
								<iconify-icon icon="mdi:clock-outline" class="text-lg sm:text-2xl"></iconify-icon>
							</div>
							<div class="min-w-0">
								<p
									class="pe-5 text-[10px] sm:text-xs opacity-60 uppercase font-bold tracking-wider truncate"
								>
									{queue_pending()}
								</p>
								<p class="text-lg sm:text-2xl font-bold">{data.stats.pending}</p>
							</div>
						</div>
					</AdminCard>
				</a>
				<div class="absolute top-2 inset-e-2 z-10">
					<Tooltip
						title="Jobs waiting for their scheduled time or awaiting an available background worker"
					>
						<HelpIcon ariaLabel="Pending jobs information" />
					</Tooltip>
				</div>
			</div>

			<div class="relative block no-underline text-inherit w-full col-span-2 sm:col-span-1">
				<a
					aria-label={queue_view_running_aria()}
					href={getFilterUrl('running')}
					class="block no-underline text-inherit h-full"
					data-testid="queue-stat-running"
					data-preload="hover"
				>
					<AdminCard
						class="p-2 sm:p-4 border border-(--admin-border-default) bg-(--admin-bg-card,var(--color-surface-50)) dark:bg-surface-900/20 backdrop-blur-md shadow-xs hover:border-tertiary-500 dark:hover:border-primary-500 transition-colors h-full"
					>
						<div class="flex items-center gap-2 sm:gap-3">
							<div
								class="hidden sm:block p-1.5 sm:p-2 rounded bg-tertiary-500/10 text-tertiary-600 dark:bg-primary-500/10 dark:text-primary-400 shrink-0"
							>
								<iconify-icon icon="mdi:loading" class="text-lg sm:text-2xl"></iconify-icon>
							</div>
							<div class="min-w-0">
								<p
									class="pe-4 text-[9px] sm:text-xs opacity-60 uppercase font-bold tracking-wider truncate"
								>
									{queue_running()}
								</p>
								<p class="text-base sm:text-2xl font-bold">{data.stats.running}</p>
							</div>
						</div>
					</AdminCard>
				</a>
				<div class="absolute top-1.5 inset-e-1.5 sm:top-2 sm:inset-e-2 z-10">
					<Tooltip
						title="Jobs currently being claimed and executed by a background worker right now"
					>
						<HelpIcon ariaLabel="Running jobs information" />
					</Tooltip>
				</div>
			</div>

			<div class="relative block no-underline text-inherit w-full col-span-2 sm:col-span-1">
				<a
					aria-label={queue_view_completed_aria()}
					href={getFilterUrl('completed')}
					class="block no-underline text-inherit h-full"
					data-testid="queue-stat-completed"
					data-preload="hover"
				>
					<AdminCard
						class="p-2 sm:p-4 border border-(--admin-border-default) bg-(--admin-bg-card,var(--color-surface-50)) dark:bg-surface-900/20 backdrop-blur-md shadow-xs hover:border-success-500 transition-colors h-full"
					>
						<div class="flex items-center gap-2 sm:gap-3">
							<div
								class="hidden sm:block p-1.5 sm:p-2 rounded bg-success-500/10 text-success-500 dark:text-success-400 shrink-0"
							>
								<iconify-icon
									icon="mdi:check-circle-outline"
									class="text-lg sm:text-2xl"
								></iconify-icon>
							</div>
							<div class="min-w-0">
								<p
									class="pe-4 text-[9px] sm:text-xs opacity-60 uppercase font-bold tracking-wider truncate"
								>
									{queue_completed()}
								</p>
								<p class="text-base sm:text-2xl font-bold">{data.stats.completed}</p>
							</div>
						</div>
					</AdminCard>
				</a>
				<div class="absolute top-1.5 inset-e-1.5 sm:top-2 sm:inset-e-2 z-10">
					<Tooltip title="Jobs that have finished successfully (auto-pruned after 7 days)">
						<HelpIcon ariaLabel="Completed jobs information" />
					</Tooltip>
				</div>
			</div>

			<div class="relative block no-underline text-inherit w-full col-span-2 sm:col-span-1">
				<a
					aria-label={queue_view_failed_aria()}
					href={getFilterUrl('failed')}
					class="block no-underline text-inherit h-full"
					data-testid="queue-stat-failed"
					data-preload="hover"
				>
					<AdminCard
						class="p-2 sm:p-4 border border-(--admin-border-default) bg-(--admin-bg-card,var(--color-surface-50)) dark:bg-surface-900/20 backdrop-blur-md shadow-xs hover:border-error-500 transition-colors h-full"
					>
						<div class="flex items-center gap-2 sm:gap-3">
							<div
								class="hidden sm:block p-1.5 sm:p-2 rounded bg-error-500/10 text-error-500 dark:text-error-400 shrink-0"
							>
								<iconify-icon
									icon="mdi:alert-circle-outline"
									class="text-lg sm:text-2xl"
								></iconify-icon>
							</div>
							<div class="min-w-0">
								<p
									class="pe-4 text-[9px] sm:text-xs opacity-60 uppercase font-bold tracking-wider truncate"
								>
									{queue_failed()}
								</p>
								<p class="text-base sm:text-2xl font-bold">{data.stats.failed}</p>
							</div>
						</div>
					</AdminCard>
				</a>
				<div class="absolute top-1.5 inset-e-1.5 sm:top-2 sm:inset-e-2 z-10">
					<Tooltip
						title="Jobs that exhausted their retries and crashed with an error (click row to inspect error)"
					>
						<HelpIcon ariaLabel="Failed jobs information" />
					</Tooltip>
				</div>
			</div>
		</div>

		<div class="mt-2 sm:mt-4 flex shrink-0 flex-wrap items-center justify-between gap-2 sm:gap-4">
			<div class="flex items-center gap-2">
				<h2 class="text-base sm:text-lg font-bold">{queue_recent()}</h2>
				{#if page.url.searchParams.has('status')}
					<Badge variant="primary" size="sm" class="uppercase" data-testid="queue-filter-badge">
						{queue_filter()}
						{page.url.searchParams.get('status')}
					</Badge>
					<Button variant="ghost" size="sm" href={getFilterUrl()} data-testid="queue-clear-filter">
						{queue_clear_filter()}
					</Button>
				{/if}
			</div>

			<div class="flex flex-wrap items-center gap-1.5 sm:gap-2">
				<Button
					variant={page.url.searchParams.get('hideRoutine') === 'true' ? 'secondary' : 'ghost'}
					size="sm"
					onclick={toggleHideRoutine}
					leadingIcon={
						page.url.searchParams.get('hideRoutine') === 'true'
							? 'mdi:eye-off-outline'
							: 'mdi:eye-outline'
					}
					data-testid="queue-toggle-routine"
					class="px-2 sm:px-3 text-xs whitespace-nowrap"
				>
					<span class="sm:hidden">
						{page.url.searchParams.get('hideRoutine') === 'true' ? 'User/Errors' : 'Heartbeats'}
					</span>
					<span class="hidden sm:inline">
						{page.url.searchParams.get('hideRoutine') === 'true'
							? 'Showing User & Error Jobs'
							: 'Hide Empty Heartbeats'}
					</span>
				</Button>

				<Button
					variant="warning"
					disabled={isRetryingFailed || (data.stats.failed ?? 0) === 0}
					onclick={handleRetryFailed}
					size="sm"
					leadingIcon="mdi:refresh"
					data-testid="queue-retry-failed"
					class="px-2 sm:px-3 text-xs whitespace-nowrap"
				>
					<span class="sm:hidden">{button_retry()}</span>
					<span class="hidden sm:inline">{button_retry()} {queue_failed()}</span>
				</Button>

				<Button
					variant="ghost"
					disabled={isClearing || (data.stats.completed ?? 0) === 0}
					onclick={handleClearCompleted}
					size="sm"
					leadingIcon="mdi:broom"
					data-testid="queue-clear-completed"
					class="px-2 sm:px-3 text-xs whitespace-nowrap"
				>
					<span class="sm:hidden">Clear</span>
					<span class="hidden sm:inline">{queue_clear_completed()}</span>
				</Button>
			</div>
		</div>

		<!-- Single scroll container: the shell owns the page, this card fills the rest and
		     SmartTableShell scrolls the body (sticky header + pinned pagination). -->
		<div in:adminFade class="flex min-h-0 flex-1 flex-col">
			<AdminCard
				class="my-2 flex h-full min-h-0 w-full flex-col sm:my-3"
				data-testid="queue-jobs-table"
			>
				<SmartTableShell
					empty={data.jobs.length === 0}
					emptyTitle={queue_empty()}
					emptyDescription={hasActiveFilter ? QUEUE_FILTERED_EMPTY_DESC : QUEUE_IDLE_EMPTY_DESC}
					emptyIcon={hasActiveFilter ? 'mdi:filter-off-outline' : 'mdi:tray-off'}
					showPagination={data.totalCount > 0}
					{currentPage}
					rowsPerPage={pageSize}
					{pagesCount}
					totalItems={data.totalCount}
					rowsPerPageOptions={[10, 25, 50, 100]}
					onUpdatePage={(next) => navigateSafely(getPaginationUrl((next - 1) * pageSize))}
					onUpdateRowsPerPage={(rows) => navigateSafely(getLimitUrl(rows))}
				>
					{#snippet emptyAction()}
						<div data-testid="queue-empty-action" class="flex items-center justify-center gap-2">
							{#if hasActiveFilter}
								<Button
									variant="tertiary"
									size="sm"
									href={getResetFiltersUrl()}
									leadingIcon="mdi:filter-off-outline"
									data-testid="queue-empty-clear-filter"
								>
									{queue_clear_filter()}
								</Button>
							{:else}
								<Button
									variant="ghost"
									size="sm"
									onclick={handleRefresh}
									loading={isRefreshing}
									leadingIcon="mdi:refresh"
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
								{#each
									[
										{ key: '_id', label: queue_job_id() },
										{ key: 'taskType', label: queue_task_type() },
										{ key: 'status', label: queue_status() },
										{ key: 'attempts', label: queue_attempts() },
										{ key: 'nextRunAt', label: queue_next_run() },
										{ key: 'createdAt', label: queue_created() }
									] as col (col.key)
								}
									{const isSorted = $derived(
										(page.url.searchParams.get('sort') || 'createdAt') === col.key
									)}
									{const sortDir = $derived(
										page.url.searchParams.get('order') === 'asc' ? 'ascending' : 'descending'
									)}
									<th class="{SMART_TABLE_TH} text-center" aria-sort={isSorted ? sortDir : 'none'}>
										<button
											type="button"
											class="inline-flex items-center gap-1 rounded font-semibold tracking-wider hover:text-tertiary-600 dark:hover:text-primary-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
											onclick={() => handleSort(col.key)}
										>
											{col.label}
											{#if isSorted}
												<iconify-icon
													icon={
														page.url.searchParams.get('order') === 'asc'
															? 'mdi:arrow-up'
															: 'mdi:arrow-down'
													}
													class="text-tertiary-600 dark:text-primary-400"
													aria-hidden="true"
												></iconify-icon>
											{/if}
										</button>
									</th>
								{/each}
								<th class="{SMART_TABLE_TH} text-center">{queue_actions()}</th>
							</tr>
						</thead>
						<tbody class="divide-y divide-surface-200/30 dark:divide-surface-700/30">
							{#each data.jobs as job (job._id)}
								<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
								<tr
									class="{SMART_TABLE_ROW_HOVER} cursor-pointer"
									data-testid="queue-job-row"
									onclick={(event) => {
										// Row = mouse shortcut; the eye button below is the accessible trigger.
										if ((event.target as HTMLElement).closest('button, a')) return;
										openDetails(job);
									}}
								>
									<td class={SMART_TABLE_TD}>
										<Tooltip title={job._id}>
											<span class="font-mono text-xs text-tertiary-600 dark:text-primary-500">
												{job._id.slice(0, 8)}...
											</span>
										</Tooltip>
									</td>
									<td class={SMART_TABLE_TD}>
										<span class="font-medium">{job.taskType}</span>
									</td>
									<td class={SMART_TABLE_TD}>
										<div class="flex items-center justify-center gap-2">
											<Badge
												{...statusBadgeProps[job.status]}
												size="sm"
												class="uppercase flex items-center gap-1"
											>
												<iconify-icon icon={statusIcons[job.status]}></iconify-icon>
												{job.status}
											</Badge>
											{#if job.lastError}
												<Tooltip title={job.lastError}>
													<iconify-icon
														icon="mdi:information-outline"
														class="text-error-500 cursor-help"
													></iconify-icon>
												</Tooltip>
											{/if}
										</div>
									</td>
									<td class={SMART_TABLE_TD}>{job.attempts} / {job.maxAttempts}</td>
									<td class={SMART_TABLE_TD}>
										{nextRunLabel(job)}
									</td>
									<td class="{SMART_TABLE_TD} text-(--admin-text-muted)">
										{formatDate(job.createdAt)}
									</td>
									<td class={SMART_TABLE_TD}>
										<div class="flex items-center justify-center gap-1">
											<Tooltip title={queue_details_title()}>
												<Button
													variant="ghost"
													onclick={() => openDetails(job)}
													size="sm"
													data-testid="queue-job-details"
													aria-label={queue_details_aria({ task: job.taskType, id: job._id })}
												>
													<iconify-icon icon="mdi:eye-outline"></iconify-icon>
												</Button>
											</Tooltip>

											{#if job.status === 'failed'}
												<Tooltip title={queue_retry_title()}>
													<Button
														variant="primary"
														disabled={isRetrying}
														onclick={() => handleRetrySingleJob(job._id)}
														aria-label={queue_retry_title()}
														size="sm"
													>
														<iconify-icon icon="mdi:replay" aria-hidden="true"></iconify-icon>
													</Button>
												</Tooltip>
											{/if}

											<Tooltip title={queue_delete_title()}>
												<Button
													variant="error"
													disabled={isDeleting}
													onclick={() => handleDeleteJob(job._id)}
													size="sm"
													data-testid="queue-job-delete"
													aria-label={queue_delete_aria({ id: job._id })}
												>
													<iconify-icon icon="mdi:trash-can-outline"></iconify-icon>
												</Button>
											</Tooltip>
										</div>
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</SmartTableShell>
			</AdminCard>
		</div>
	</div>

	<!-- Row details: what the task type does, the raw payload and the last error. -->
	<Modal
		bind:open={detailsOpen}
		title={queue_details_title()}
		size="lg"
		data-testid="queue-job-details-modal"
	>
		{#if selectedJob}
			<div class="space-y-5">
				<div class="flex flex-wrap items-center gap-2">
					<Badge
						{...statusBadgeProps[selectedJob.status]}
						size="sm"
						class="uppercase flex items-center gap-1"
					>
						<iconify-icon icon={statusIcons[selectedJob.status]}></iconify-icon>
						{selectedJob.status}
					</Badge>
					<span class="font-mono text-sm">{selectedJob.taskType}</span>
				</div>

				<p class="text-xs text-surface-500">
					{taskDescriptions[selectedJob.taskType] ??
						'A job dispatched by a plugin. The payload below is what the handler received.'}
				</p>

				<dl class="grid grid-cols-1 gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[9rem_1fr]">
					<dt class="text-surface-500">{queue_job_id()}</dt>
					<dd class="font-mono text-xs break-all">{selectedJob._id}</dd>
					<dt class="text-surface-500">{queue_attempts()}</dt>
					<dd>{selectedJob.attempts} / {selectedJob.maxAttempts}</dd>
					<dt class="text-surface-500">{queue_created()}</dt>
					<dd title={isoTitle(selectedJob.createdAt)}>{formatDate(selectedJob.createdAt)}</dd>
					<dt class="text-surface-500">{queue_last_update()}</dt>
					<dd title={isoTitle(selectedJob.updatedAt)}>{formatDate(selectedJob.updatedAt)}</dd>
					<dt class="text-surface-500">{queue_next_run()}</dt>
					<dd
						title={isoTitle(
							selectedJob.status === 'completed' ? selectedJob.updatedAt : selectedJob.nextRunAt
						)}
					>
						{nextRunLabel(selectedJob)}
					</dd>
					{#if selectedJob.tenantId}
						<dt class="text-surface-500">{queue_tenant()}</dt>
						<dd class="font-mono text-xs">{selectedJob.tenantId}</dd>
					{/if}
				</dl>

				{#if selectedJob.lastError}
					<div class="space-y-1">
						<h4 class="text-xs font-semibold uppercase tracking-wide text-error-500">
							{queue_last_error()}
						</h4>
						<pre
							class="overflow-x-auto whitespace-pre-wrap rounded border border-error-500/30 bg-error-500/10 p-3 font-mono text-xs text-error-500"
							>{selectedJob.lastError}</pre>
					</div>
				{/if}

				<div class="space-y-1">
					<h4 class="text-xs font-semibold uppercase tracking-wide text-surface-500">
						{queue_payload()}
					</h4>
					<pre
						class="max-h-64 overflow-auto rounded border border-surface-500/30 bg-surface-900 p-3 font-mono text-xs text-surface-100"
						>{
							typeof selectedJob.payload === 'string'
								? (() => {
										try {
											return JSON.stringify(JSON.parse(selectedJob.payload), null, 2);
										} catch {
											return selectedJob.payload;
										}
									})()
								: JSON.stringify(selectedJob.payload ?? {}, null, 2)
						}</pre>
				</div>
			</div>
		{/if}

		{#snippet footer()}
			<div class="flex justify-end gap-2">
				{#if selectedJob?.status === 'failed'}
					<Button
						variant="primary"
						loading={isRetrying}
						disabled={isRetrying}
						leadingIcon="mdi:replay"
						onclick={() => selectedJob && handleRetrySingleJob(selectedJob._id, true)}
						data-testid="queue-details-retry"
					>
						{button_retry()}
					</Button>
				{/if}
				<Button variant="secondary" onclick={() => (detailsOpen = false)}>{button_close()}</Button>
			</div>
		{/snippet}
	</Modal>

	<StickyActions>
		<div class="flex w-full items-center justify-center sm:justify-end">
			<Button
				variant="surface"
				onclick={handleRefresh}
				loading={isRefreshing}
				disabled={isRefreshing}
				leadingIcon="mdi:refresh"
				data-testid="queue-refresh"
				aria-label={queue_refresh_aria()}
				class="w-full sm:w-auto h-9 sm:h-10 justify-center"
			>
				{button_refresh()}
			</Button>
		</div>
	</StickyActions>
</AdminPageShell>
