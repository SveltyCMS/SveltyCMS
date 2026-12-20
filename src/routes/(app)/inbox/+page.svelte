<!-- copy:ignore-file -->
<!--
@file src/routes/(app)/inbox/+page.svelte
@component
**Inbox — the ONE messages UI**

Reads the unread count and the message list the server already loaded (no
client round trip on first paint), lets the reader mark one or all messages
read, and exposes the per-user "email me a copy" toggle (off by default).

### Props
- `data` {PageData} — `messages`, `unread`, `emailNotifications`, `unavailable`

### Features
- unread count in the page header, per-row unread marker
- mark-as-read / mark-all forms (progressive enhancement; no client JS required)
- notification vs direct badge, role broadcasts labeled
- honest empty and unavailable states

Localized copy is still English-only here: adding the keys means touching all
eight locale bundles, which is tracked separately from this backbone.
-->

<script lang="ts">
	import type { PageData } from './$types';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import { formatDateTime } from '@utils/format-date';

	interface Props {
		data: PageData;
	}

	const { data }: Props = $props();

	const messages = $derived(data.messages ?? []);
	const unread = $derived(data.unread ?? 0);
	const unavailable = $derived(data.unavailable === true);
	const emailOn = $derived(data.emailNotifications === true);
	const pendingQueue = $derived(data.pendingQueue ?? []);

	let collectionFilter = $state('all');
	let stateFilter = $state('all');
	let selectedKeys = $state<string[]>([]);
	let rejectComment = $state('');

	const queueCollections = $derived(
		[...new Set(pendingQueue.map((item) => item.collectionId))].sort()
	);
	const queueStates = $derived([
		...new Map(pendingQueue.map((item) => [item.currentState, item.stateLabel])).entries()
	]);
	const filteredQueue = $derived(
		pendingQueue.filter(
			(item) =>
				(collectionFilter === 'all' || item.collectionId === collectionFilter) &&
				(stateFilter === 'all' || item.currentState === stateFilter)
		)
	);
	const filteredKeys = $derived(
		filteredQueue.map((item) => `${item.collectionId}::${item.entryId}`)
	);
	const allFilteredSelected = $derived(
		filteredKeys.length > 0 && filteredKeys.every((key) => selectedKeys.includes(key))
	);

	function toggleSelectAll() {
		if (allFilteredSelected) {
			selectedKeys = selectedKeys.filter((key) => !filteredKeys.includes(key));
		} else {
			selectedKeys = [...new Set([...selectedKeys, ...filteredKeys])];
		}
	}

	function toggleItem(key: string) {
		if (selectedKeys.includes(key)) {
			selectedKeys = selectedKeys.filter((k) => k !== key);
		} else {
			selectedKeys = [...selectedKeys, key];
		}
	}

	function when(iso: string): string {
		return formatDateTime(iso, { dateStyle: 'medium', timeStyle: 'short' }, undefined, '—');
	}
</script>

<svelte:head>
	<title>Inbox · SveltyCMS</title>
</svelte:head>

<AdminPageShell
	title="Inbox"
	icon="mdi:inbox"
	highlight="Inbox"
	description="Review requests and direct messages addressed to you or one of your roles."
	showBackButton={true}
	backUrl="/dashboard"
>
	{#snippet actions()}
		<div class="flex items-center gap-2">
			<span
				class="rounded-full border border-primary-500/30 bg-primary-500/10 px-2.5 py-1 text-xs font-semibold text-surface-900 dark:bg-primary-900/20 dark:text-surface-100"
				data-testid="inbox-unread-count"
			>
				{unread} unread
			</span>
			{#if unread > 0}
				<form method="POST" action="?/markAllRead">
					<Button type="submit" variant="tertiary" size="sm">Mark all read</Button>
				</form>
			{/if}
		</div>
	{/snippet}

	<div class="flex w-full flex-col gap-3" data-testid="inbox-page">
		{#if data.smtpConfigured}
			<AdminCard class="flex flex-wrap items-center justify-between gap-3 p-3">
				<div>
					<p class="text-sm font-medium">Email notifications</p>
					<p class="text-xs text-surface-600 dark:text-surface-400">
						Send me a copy of new notifications by email. Off by default.
					</p>
				</div>
				<form method="POST" action="?/setEmailPreference">
					<input type="hidden" name="enabled" value={emailOn ? 'false' : 'true'} />
					<Button
						type="submit"
						variant={emailOn ? 'primary' : 'tertiary'}
						size="sm"
						aria-pressed={emailOn}
						data-testid="inbox-email-toggle"
					>
						{emailOn ? 'On' : 'Off'}
					</Button>
				</form>
			</AdminCard>
		{/if}

		{#if pendingQueue.length > 0}
			<AdminCard class="flex flex-col gap-3 p-3" data-testid="reviewer-queue">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="flex items-center gap-2">
						<h2 class="text-sm font-semibold">Reviewer Queue</h2>
						<span
							class="rounded-full border border-primary-500/30 bg-primary-500/10 px-2 py-0.5 text-xs font-semibold text-surface-900 dark:bg-primary-900/20 dark:text-surface-100"
						>
							{filteredQueue.length}
						</span>
					</div>
					<div class="flex flex-wrap items-center gap-2">
						<label class="sr-only" for="queue-collection-filter">Filter by collection</label>
						<select
							id="queue-collection-filter"
							bind:value={collectionFilter}
							class="rounded border border-surface-500/30 bg-transparent px-2 py-1 text-xs"
							data-testid="queue-collection-filter"
						>
							<option value="all">All collections</option>
							{#each queueCollections as col (col)}
								<option value={col}>{col}</option>
							{/each}
						</select>

						<label class="sr-only" for="queue-state-filter">Filter by state</label>
						<select
							id="queue-state-filter"
							bind:value={stateFilter}
							class="rounded border border-surface-500/30 bg-transparent px-2 py-1 text-xs"
							data-testid="queue-state-filter"
						>
							<option value="all">All states</option>
							{#each queueStates as [stateId, stateLabel] (stateId)}
								<option value={stateId}>{stateLabel}</option>
							{/each}
						</select>
					</div>
				</div>

				<form method="POST" class="flex flex-col gap-2">
					<div
						class="flex flex-wrap items-center justify-between gap-2 border-b border-surface-500/20 pb-2"
					>
						<label class="flex items-center gap-2 text-xs font-medium">
							<input
								type="checkbox"
								checked={allFilteredSelected}
								onchange={toggleSelectAll}
								aria-label="Select all filtered review items"
								data-testid="queue-select-all"
							/>
							<span>Select all ({selectedKeys.length} selected)</span>
						</label>

						<div class="flex flex-wrap items-center gap-2">
							<Button
								type="submit"
								formaction="?/bulkApprove"
								variant="primary"
								size="sm"
								disabled={selectedKeys.length === 0}
								data-testid="queue-bulk-approve"
							>
								Approve ({selectedKeys.length})
							</Button>
							<input
								type="text"
								name="comment"
								bind:value={rejectComment}
								placeholder="Rejection reason..."
								aria-label="Rejection reason"
								class="rounded border border-surface-500/30 bg-transparent px-2 py-1 text-xs"
								data-testid="queue-reject-comment"
							/>
							<Button
								type="submit"
								formaction="?/bulkReject"
								variant="tertiary"
								size="sm"
								disabled={selectedKeys.length === 0 || !rejectComment.trim()}
								data-testid="queue-bulk-reject"
							>
								Reject ({selectedKeys.length})
							</Button>
						</div>
					</div>

					{#if filteredQueue.length === 0}
						<p class="py-2 text-xs text-surface-600 dark:text-surface-400">
							No pending items match the current filters.
						</p>
					{:else}
						<ul class="flex flex-col gap-1.5" data-testid="queue-list">
							{#each filteredQueue as item (`${item.collectionId}::${item.entryId}`)}
								{const itemKey = $derived(`${item.collectionId}::${item.entryId}`)}
								<li
									class="flex flex-wrap items-center justify-between gap-2 rounded border border-surface-500/20 p-2"
								>
									<label class="flex min-w-0 items-center gap-2">
										<input
											type="checkbox"
											name="selected"
											value={itemKey}
											checked={selectedKeys.includes(itemKey)}
											onchange={() => toggleItem(itemKey)}
											aria-label={`Select ${item.entryTitle}`}
										/>
										<span class="truncate text-sm font-medium">{item.entryTitle}</span>
									</label>
									<div class="flex items-center gap-2">
										<span
											class="rounded bg-surface-500/10 px-1.5 py-0.5 text-[11px] text-surface-600 dark:text-surface-400"
										>
											{item.collectionId} · {item.stateLabel}
										</span>
										<Button href={item.editUrl} variant="ghost" size="sm" data-preload="hover">
											Review
										</Button>
									</div>
								</li>
							{/each}
						</ul>
					{/if}
				</form>
			</AdminCard>
		{/if}

		{#if unavailable}
			<AdminCard class="p-4">
				<p class="text-sm">
					The inbox is not available right now — the database did not answer. Try again shortly.
				</p>
			</AdminCard>
		{:else if messages.length === 0}
			<AdminCard class="p-6 text-center">
				<p class="text-sm font-medium">Nothing here yet.</p>
				<p class="mt-1 text-xs text-surface-600 dark:text-surface-400">
					Workflow notifications addressed to you or your roles will appear here.
				</p>
			</AdminCard>
		{:else}
			<ul class="flex flex-col gap-2" data-testid="inbox-list">
				{#each messages as message (message.id)}
					<li>
						<AdminCard
							class="flex flex-col gap-2 p-3 {message.readAt
								? ''
								: 'border-s-primary-500/40 bg-primary-500/10 dark:bg-primary-900/20'}"
						>
							<div class="flex flex-wrap items-start justify-between gap-2">
								<div class="flex min-w-0 items-center gap-2">
									{#if !message.readAt}
										<span class="size-2 shrink-0 rounded-full bg-primary-500" aria-label="Unread"
										></span>
									{/if}
									<h2 class="truncate text-sm font-semibold">{message.subject}</h2>
								</div>
								<div class="flex items-center gap-2">
									<span
										class="rounded bg-surface-500/10 px-1.5 py-0.5 text-[11px] uppercase tracking-wide text-surface-600 dark:bg-surface-900/20 dark:text-surface-400"
									>
										{message.kind}
										{#if message.recipientRoleId}
											· role {message.recipientRoleId}
										{/if}
									</span>
									{#if message.resolvedAt}
										<span
											class="rounded bg-success-500/10 px-1.5 py-0.5 text-[11px] uppercase tracking-wide text-success-500 dark:bg-success-900/20 dark:text-success-400"
											data-testid="inbox-resolved"
										>
											Resolved
										</span>
									{/if}
									<time
										class="text-xs text-surface-600 dark:text-surface-400"
										datetime={message.createdAt}
									>
										{when(message.createdAt)}
									</time>
								</div>
							</div>
							<p class="whitespace-pre-line text-sm text-surface-600 dark:text-surface-400">
								{message.body}
							</p>
							{#if message.url || !message.readAt}
								<div class="flex flex-wrap items-center gap-2">
									{#if message.url}
										<Button
											href={message.url}
											variant="primary"
											size="sm"
											data-preload="hover"
											data-testid="inbox-open-entry"
										>
											Open entry
										</Button>
									{/if}
									{#if !message.readAt}
										<form method="POST" action="?/markRead">
											<input type="hidden" name="id" value={message.id} />
											<Button type="submit" variant="tertiary" size="sm">Mark read</Button>
										</form>
									{/if}
								</div>
							{/if}
						</AdminCard>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
</AdminPageShell>
