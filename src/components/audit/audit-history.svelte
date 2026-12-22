<!--
@file src/components/audit/audit-history.svelte
@component AuditHistory – Displays chained audit logs for a content item with verification UI
@features
- Filtered audit log list for a specific content entry
- Visual cryptographic chain indicator (connected dots with colors)
- "Verify Chain" button that validates SHA-256 integrity
- Shows timestamp, actor, action, and details
- Multi-tenant aware with chain verification scoping
- Accessible: keyboard navigable, ARIA-live regions for verification results
-->

<script lang="ts">
	import { queryAuditLogs, verifyAuditChain } from '@src/routes/(app)/audit-history.remote';
	import { collections } from '@src/stores/collection-store.svelte';
	import { createAsyncResource } from '@utils/async-resource.svelte';
	import Button from '@components/ui/button.svelte';
	import { formatDateTime } from '@utils/format-date';
	import { page } from '$app/state';

	interface AuditLogEntry {
		_id?: string;
		action: string;
		timestamp?: string;
		actorEmail?: string;
		actorRole?: string;
		details?: Record<string, unknown>;
		previousHash?: string;
		chainHash?: string;
	}

	interface ChainVerificationResult {
		valid: boolean;
		brokenAt: number | null;
		totalEntries: number;
		tamperedEntries: number;
		/** Set by `verifyChain()` so a bare "valid" cannot hide a stale checkpoint. */
		checkpointPersistence?: {
			healthy: boolean;
			consecutiveFailures: number;
			lastFailureAt: string | null;
			lastMessage: string | null;
		};
		details?: string[];
	}

	interface Props {
		/** Optional content entry ID to filter audit logs for */
		entryId?: string;
		/** Maximum number of logs to display */
		limit?: number;
	}

	const { entryId, limit = 50 }: Props = $props();

	let verifyResult = $state<ChainVerificationResult | null>(null);
	let isVerifying = $state(false);

	const user = $derived(page.data.layoutUser ?? page.data.user);
	const canViewAuditLogs = $derived(
		page.data.isAdmin === true ||
			(Array.isArray(user?.permissions) && (user.permissions as string[]).includes('config:audit'))
	);

	// Derive target ID from current entry or props
	let targetId = $derived(
		entryId ?? ((collections.activeValue as Record<string, unknown>)?._id as string | undefined)
	);

	// Controlled async resource — supersedes stale responses when switching entries rapidly
	const logsResource = createAsyncResource<{ targetId: string; limit: number }, AuditLogEntry[]>(
		() => (canViewAuditLogs && targetId ? { targetId, limit } : null),
		async ({ targetId: id, limit: lim }) => {
			const result = await queryAuditLogs({ targetId: id, limit: lim });
			if (!result) {
				throw new Error('Failed to load audit logs');
			}
			if (Array.isArray(result)) {
				return result as AuditLogEntry[];
			}
			if (result.success === false) {
				throw new Error(result.message ?? 'Failed to load audit logs');
			}
			return (result.data ?? []) as AuditLogEntry[];
		},
		{ initialData: [], keepPreviousData: false }
	);

	const logs = $derived(targetId ? (logsResource.data ?? []) : []);
	const isLoading = $derived(logsResource.loading);
	const error = $derived(
		targetId && logsResource.error
			? logsResource.error instanceof Error
				? logsResource.error.message
				: String(logsResource.error)
			: null
	);

	/** Verify the audit chain integrity */
	async function handleVerifyChain() {
		isVerifying = true;
		verifyResult = null;
		try {
			const result = await verifyAuditChain({});
			if (result && typeof result === 'object' && 'valid' in result) {
				verifyResult = result as ChainVerificationResult;
			} else {
				verifyResult = {
					valid: false,
					brokenAt: null,
					totalEntries: 0,
					tamperedEntries: 0,
					details: ['Unexpected verification response']
				};
			}
		} catch (err) {
			verifyResult = {
				valid: false,
				brokenAt: null,
				totalEntries: 0,
				tamperedEntries: 0,
				details: [String(err)]
			};
		} finally {
			isVerifying = false;
		}
	}

	/** Format a timestamp for display */
	function formatTimestamp(ts: string | undefined): string {
		if (!ts) return '-';
		return formatDateTime(
			ts,
			{
				year: 'numeric',
				month: 'short',
				day: '2-digit',
				hour: '2-digit',
				minute: '2-digit'
			},
			undefined,
			ts
		);
	}

	interface AuditFieldDiffItem {
		field: string;
		before: unknown;
		after: unknown;
		redacted: boolean;
	}

	/** Truncate long strings for display */
	function truncate(str: string, maxLen = 60): string {
		if (str.length <= maxLen) return str;
		return str.slice(0, maxLen) + '...';
	}

	function extractFieldDiffs(details?: Record<string, unknown>): AuditFieldDiffItem[] {
		if (!details || typeof details !== 'object') return [];
		const raw = details.diff ?? details.changes;
		if (!raw) return [];

		if (Array.isArray(raw)) {
			const items: AuditFieldDiffItem[] = [];
			for (const entry of raw) {
				if (!entry || typeof entry !== 'object') continue;
				const rec = entry as Record<string, unknown>;
				if (typeof rec.field !== 'string' || !rec.field) continue;
				const before = rec.before;
				const after = rec.after;
				items.push({
					field: rec.field,
					before,
					after,
					redacted: rec.redacted === true || before === '[REDACTED]' || after === '[REDACTED]'
				});
			}
			return items;
		}

		if (typeof raw === 'object') {
			const items: AuditFieldDiffItem[] = [];
			for (const [field, change] of Object.entries(raw as Record<string, unknown>)) {
				if (!change || typeof change !== 'object') continue;
				const rec = change as Record<string, unknown>;
				const before = 'before' in rec ? rec.before : rec.old;
				const after = 'after' in rec ? rec.after : rec.new;
				items.push({
					field,
					before,
					after,
					redacted: rec.redacted === true || before === '[REDACTED]' || after === '[REDACTED]'
				});
			}
			return items;
		}

		return [];
	}

	function formatDiffValue(value: unknown, maxLen = 36): string {
		if (value === undefined) return '∅';
		if (value === null) return 'null';
		const formatted =
			typeof value === 'string'
				? value
				: typeof value === 'number' || typeof value === 'boolean'
					? String(value)
					: JSON.stringify(value);
		return formatted.length > maxLen ? `${formatted.slice(0, maxLen)}…` : formatted;
	}

	function getRemainingDetails(details?: Record<string, unknown>): Record<string, unknown> | null {
		if (!details || typeof details !== 'object') return null;
		const rest: Record<string, unknown> = {};
		let hasKeys = false;
		for (const [key, value] of Object.entries(details)) {
			if (key === 'diff' || key === 'changes') continue;
			rest[key] = value;
			hasKeys = true;
		}
		return hasKeys ? rest : null;
	}
</script>

{#if canViewAuditLogs}
	<div class="audit-history flex flex-col gap-3">
		<!-- Header with verify button -->
		<div class="flex items-center justify-between">
			<h3 class="text-sm font-semibold text-(--admin-text-muted)">Audit History</h3>
			<Button
				variant="ghost"
				onclick={handleVerifyChain}
				disabled={isVerifying}
				class="rounded px-2 py-1 text-xs font-medium transition-colors {isVerifying
					? 'cursor-wait bg-surface-200 text-surface-500 dark:bg-surface-700 dark:text-surface-400'
					: 'bg-tertiary-500/10 text-tertiary-600 hover:bg-tertiary-200 dark:bg-tertiary-900/20 dark:text-tertiary-400 dark:hover:bg-tertiary-900/50'}"
				aria-label="Verify audit chain integrity"
			>
				{#if isVerifying}
					<span class="inline-block animate-spin">⟳</span>
					Verifying...
				{:else}
					🔗 Verify Chain
				{/if}
			</Button>
		</div>

		<!-- Verification result -->
		{#if verifyResult && verifyResult.valid && verifyResult.totalEntries === 0}
			<!-- Neutral empty state: an empty chain has nothing to verify. Rendering the
		     red "Chain Broken" block here made a fresh install look tampered. -->
			<div
				class="rounded border border-surface-500/30 bg-surface-500/10 p-2 text-xs text-(--admin-text-muted) dark:border-surface-500/40"
				role="status"
				aria-live="polite"
				aria-atomic="true"
				data-testid="audit-chain-empty"
			>
				<div class="flex items-center gap-1.5 font-semibold">
					<span aria-hidden="true">📋</span>
					No audit entries yet
				</div>
				<div class="mt-1 ps-4 text-[11px] opacity-80">
					The audit chain is empty, so there is nothing to verify.
				</div>
				{#if verifyResult.details && verifyResult.details.length > 0}
					<div class="mt-1 space-y-0.5 ps-4">
						{#each verifyResult.details as detail, i (i)}
							<div class="text-[11px] opacity-80">{detail}</div>
						{/each}
					</div>
				{/if}
			</div>
		{:else if verifyResult}
			<div
				class="rounded border p-2 text-xs {verifyResult.valid
					? 'border-success-500/30 bg-success-500/10 text-success-600 dark:border-success-500/40 dark:bg-success-900/20 dark:text-success-400'
					: 'border-error-500/30 bg-error-500/10 text-error-600 dark:border-error-500/40 dark:bg-error-900/20 dark:text-error-400'}"
				role="status"
				aria-live="polite"
				aria-atomic="true"
			>
				{#if verifyResult.valid}
					<div class="flex items-center gap-1.5 font-semibold">
						<span>✅</span>
						Chain Valid — {verifyResult.totalEntries} entries verified
					</div>
					{#if verifyResult.checkpointPersistence && !verifyResult.checkpointPersistence.healthy}
						<div
							class="mt-1 flex flex-col gap-0.5 ps-4 text-[11px]"
							data-testid="audit-checkpoint-warning"
						>
							<span class="font-semibold">
								Checkpoint not persisted — tail truncation may go unnoticed
							</span>
							<span class="opacity-80">
								{verifyResult.checkpointPersistence.consecutiveFailures} consecutive write
								failure(s){verifyResult.checkpointPersistence.lastFailureAt
									? `, last at ${verifyResult.checkpointPersistence.lastFailureAt}`
									: ''}{verifyResult.checkpointPersistence.lastMessage
									? `: ${verifyResult.checkpointPersistence.lastMessage}`
									: ''}
							</span>
						</div>
					{/if}
				{:else}
					<div class="flex flex-col gap-1">
						<div class="flex items-center gap-1.5 font-semibold">
							<span>⚠️</span>
							Chain Broken at entry #{verifyResult.brokenAt ?? '?'} —
							{verifyResult.tamperedEntries} of {verifyResult.totalEntries} entries tampered
						</div>
						{#if verifyResult.details && verifyResult.details.length > 0}
							<div class="mt-1 space-y-0.5 ps-4">
								{#each verifyResult.details as detail, i (i)}
									<div class="text-[11px] opacity-80">{detail}</div>
								{/each}
							</div>
						{/if}
					</div>
				{/if}
			</div>
		{/if}

		<!-- Loading state -->
		{#if isLoading}
			<div class="flex items-center justify-center py-6 text-xs text-surface-400">
				<span class="inline-block animate-spin me-2">⟳</span>
				Loading audit logs...
			</div>
		{:else if error}
			<div
				class="rounded border border-error-500/30 bg-error-500/10 p-2 text-xs text-error-600 dark:border-error-500/40 dark:bg-error-900/20 dark:text-error-400"
			>
				{error}
			</div>
		{:else if logs.length === 0 && targetId}
			<div class="py-4 text-center text-xs text-surface-400">
				No audit logs found for this entry.
			</div>
		{:else if !targetId}
			<div class="py-4 text-center text-xs text-surface-400">
				Select an entry to view its audit history.
			</div>
		{:else}
			<!-- Audit log list with chain indicators -->
			<div class="flex flex-col gap-0">
				{#each logs as log, index (log._id ?? index)}
					{const isLast = $derived(index === logs.length - 1)}
					{const previousHash = $derived(
						(log as unknown as Record<string, unknown>).previousHash as string | undefined
					)}
					{const chainHash = $derived(
						(log as unknown as Record<string, unknown>).chainHash as string | undefined
					)}
					{const hasChain = $derived(Boolean(previousHash && chainHash))}
					{const diffs = $derived(extractFieldDiffs(log.details))}
					{const extraDetails = $derived(getRemainingDetails(log.details))}

					<div class="flex gap-2">
						<!-- Chain indicator dots -->
						<div class="flex shrink-0 flex-col items-center" style="width: 16px;">
							<div
								class={
									hasChain
										? 'h-2.5 w-2.5 rounded-full border border-tertiary-500 bg-tertiary-200 dark:border-tertiary-600 dark:bg-tertiary-800'
										: 'h-2.5 w-2.5 rounded-full border border-surface-500/30 bg-surface-500/10 dark:border-surface-600 dark:bg-surface-800'
								}
								title={hasChain ? `Chain: ${chainHash!.slice(0, 16)}...` : 'No chain data'}
							></div>
							{#if !isLast}
								<div class="h-full min-h-5 w-px bg-surface-300 dark:bg-surface-600"></div>
							{/if}
						</div>

						<!-- Log entry content -->
						<div class="flex flex-1 flex-col gap-0.5 pb-3">
							<div class="flex items-center gap-1.5 text-xs">
								<span class="font-semibold text-tertiary-600 dark:text-tertiary-400">
									{log.action}
								</span>
								<span class="text-[10px] text-surface-400">
									{formatTimestamp(log.timestamp)}
								</span>
							</div>

							<div class="flex flex-wrap items-center gap-1 text-[11px] text-(--admin-text-muted)">
								{#if log.actorEmail}
									<span class="font-medium">{log.actorEmail}</span>
								{/if}
								{#if log.actorRole}
									<span class="rounded bg-surface-200 px-1 py-0.5 text-[10px] dark:bg-surface-700">
										{log.actorRole}
									</span>
								{/if}
							</div>

							{#if diffs.length > 0}
								<div class="mt-1 flex flex-col gap-1" data-testid="audit-history-diffs">
									{#each diffs as diff (diff.field)}
										<div
											class="flex flex-wrap items-center gap-1 rounded border border-surface-500/30 bg-surface-500/10 px-1.5 py-1 text-[10px]"
										>
											<span class="font-mono font-semibold text-(--admin-text-body)">
												{diff.field}
											</span>
											<span
												class="rounded border border-error-500/30 bg-error-500/10 px-1 py-0.5 font-mono text-error-500 dark:bg-error-900/20 dark:text-error-400"
												title={String(diff.before ?? '')}
											>
												{formatDiffValue(diff.before)}
											</span>
											<span class="text-surface-500 rtl:-scale-x-100" aria-hidden="true">→</span>
											<span
												class="rounded border border-success-500/30 bg-success-500/10 px-1 py-0.5 font-mono text-success-500 dark:bg-success-900/20 dark:text-success-400"
												title={String(diff.after ?? '')}
											>
												{formatDiffValue(diff.after)}
											</span>
											{#if diff.redacted}
												<span
													class="rounded border border-warning-500/30 bg-warning-500/10 px-1 py-0.5 font-medium text-warning-500 dark:bg-warning-900/20 dark:text-warning-400"
												>
													redacted
												</span>
											{/if}
										</div>
									{/each}
								</div>
							{/if}

							{#if extraDetails}
								<div class="mt-0.5 text-[10px] text-(--admin-text-muted)">
									{truncate(JSON.stringify(extraDetails))}
								</div>
							{/if}

							<!-- Chain hash preview -->
							{#if hasChain}
								<div
									class="mt-0.5 font-mono text-[9px] text-surface-300 dark:text-surface-600"
									title={chainHash}
								>
									← {previousHash!.slice(0, 8)}... | {chainHash!.slice(0, 8)}...
								</div>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		{/if}
	</div>
{/if}
