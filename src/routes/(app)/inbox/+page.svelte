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
