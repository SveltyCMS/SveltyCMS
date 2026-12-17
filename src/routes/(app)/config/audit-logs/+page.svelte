<!--
@file src/routes/(app)/config/audit-logs/+page.svelte
@component Audit Logs Viewer (/config/audit-logs)
@description Dedicated tamper-evident audit log viewer with search, filters, export, and hash-chain verification.

Features:
- Strict RBAC (`config:audit`) enforced on server load and verify action
- Search + filters for actor, event type, IP address, and date range
- Client-side CSV and JSON export of the filtered audit records
- Cryptographic hash-chain integrity verification (`Verify Chain`)
- Responsive AdminPageShell + AdminCard layout with native UI controls
-->
<script lang="ts">
	import { page } from '$app/state';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import Badge from '@components/ui/badge.svelte';
	import { formatDateTime } from '@utils/format-date';

	interface AuditLogRow {
		_id?: string;
		eventType?: string;
		action?: string;
		actorId?: string;
		actorEmail?: string;
		ipAddress?: string;
		severity?: string;
		result?: string;
		targetType?: string;
		targetId?: string;
		timestamp?: string;
	}

	interface ChainVerification {
		valid: boolean;
		checked?: number;
		totalEntries?: number;
		brokenAt?: number | string | null;
		message?: string;
	}

	let {
		data,
		form
	}: {
		data: {
			logs: AuditLogRow[];
			total: number;
			page: number;
			limit: number;
			eventTypes: string[];
			filters: {
				search: string;
				actor: string;
				eventType: string;
				ip: string;
				from: string;
				to: string;
			};
		};
		form?: { verification?: ChainVerification } | null;
	} = $props();

	let verifying = $state(false);
	let search = $derived(data.filters.search);
	let actor = $derived(data.filters.actor);
	let eventType = $derived(data.filters.eventType);
	let ip = $derived(data.filters.ip);
	let from = $derived(data.filters.from);
	let to = $derived(data.filters.to);

	const systemLanguage = $derived(
		String((page.data as { systemLanguage?: string })?.systemLanguage ?? 'en')
	);
	const verification = $derived(form?.verification ?? null);
	const totalPages = $derived(Math.max(1, Math.ceil(data.total / data.limit)));

	const eventTypeOptions = $derived([
		{ value: '', label: 'All event types' },
		...data.eventTypes.map((type) => ({ value: type, label: type }))
	]);

	function buildQueryUrl(targetPage = 1): string {
		const params = new URLSearchParams();
		if (search.trim()) params.set('search', search.trim());
		if (actor.trim()) params.set('actor', actor.trim());
		if (eventType) params.set('eventType', eventType);
		if (ip.trim()) params.set('ip', ip.trim());
		if (from) params.set('from', from);
		if (to) params.set('to', to);
		if (targetPage > 1) params.set('page', String(targetPage));
		const qs = params.toString();
		return qs ? `/config/audit-logs?${qs}` : '/config/audit-logs';
	}

	function downloadFile(filename: string, content: string, mimeType: string) {
		const blob = new Blob([content], { type: mimeType });
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		link.href = url;
		link.download = filename;
		document.body.appendChild(link);
		link.click();
		link.remove();
		URL.revokeObjectURL(url);
	}

	function exportJson() {
		downloadFile(
			'sveltycms-audit-logs.json',
			JSON.stringify(data.logs, null, 2),
			'application/json;charset=utf-8'
		);
	}

	function escapeCsv(value: unknown): string {
		const str = String(value ?? '');
		if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
		return str;
	}

	function exportCsv() {
		const headers = [
			'timestamp',
			'eventType',
			'action',
			'actorEmail',
			'actorId',
			'ipAddress',
			'severity',
			'result',
			'targetId'
		];
		const rows = data.logs.map((row) =>
			[
				row.timestamp,
				row.eventType,
				row.action,
				row.actorEmail,
				row.actorId,
				row.ipAddress,
				row.severity,
				row.result,
				row.targetId
			]
				.map(escapeCsv)
				.join(',')
		);
		downloadFile(
			'sveltycms-audit-logs.csv',
			[headers.join(','), ...rows].join('\n'),
			'text/csv;charset=utf-8'
		);
	}
</script>

<AdminPageShell title="Audit Logs" icon="mdi:shield-search">
	{#snippet actions()}
		<div class="flex flex-wrap items-center gap-2">
			<form method="POST" action="?/verifyChain" onsubmit={() => (verifying = true)}>
				<Button
					type="submit"
					variant="tertiary"
					size="sm"
					disabled={verifying}
					data-testid="audit-verify-chain"
				>
					<iconify-icon icon="mdi:link-lock" class="me-1.5"></iconify-icon>
					{verifying ? 'Verifying…' : 'Verify Chain'}
				</Button>
			</form>
			<Button variant="surface" size="sm" onclick={exportCsv} data-testid="audit-export-csv">
				<iconify-icon icon="mdi:file-delimited-outline" class="me-1.5"></iconify-icon>
				Export CSV
			</Button>
			<Button variant="surface" size="sm" onclick={exportJson} data-testid="audit-export-json">
				<iconify-icon icon="mdi:code-json" class="me-1.5"></iconify-icon>
				Export JSON
			</Button>
			<Button
				href={buildQueryUrl(data.page)}
				variant="surface"
				size="sm"
				data-testid="audit-reload"
			>
				<iconify-icon icon="mdi:refresh" class="me-1.5"></iconify-icon>
				Reload
			</Button>
		</div>
	{/snippet}

	{#if verification}
		<AdminCard class="p-4" data-testid="audit-chain-result">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex items-center gap-2">
					<Badge variant={verification.valid ? 'success' : 'error'}>
						{verification.valid ? 'Chain Verified' : 'Chain Integrity Alert'}
					</Badge>
					<span class="text-sm text-surface-600 dark:text-surface-400">
						{verification.message ||
							(verification.valid
								? `All ${verification.checked ?? verification.totalEntries ?? data.total} entries verified intact.`
								: `Integrity break detected at entry ${verification.brokenAt ?? 'unknown'}.`)}
					</span>
				</div>
			</div>
		</AdminCard>
	{/if}

	<AdminCard class="p-4" data-testid="audit-filters">
		<form
			method="GET"
			action="/config/audit-logs"
			class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6"
		>
			<Input
				name="search"
				label="Search"
				placeholder="Action, target, keyword..."
				bind:value={search}
			/>
			<Input name="actor" label="Actor" placeholder="Email or user ID" bind:value={actor} />
			<Select
				name="eventType"
				label="Event Type"
				options={eventTypeOptions}
				bind:value={eventType}
			/>
			<Input name="ip" label="IP Address" placeholder="e.g. 192.168.1.1" bind:value={ip} />
			<Input name="from" type="date" label="From" bind:value={from} />
			<Input name="to" type="date" label="To" bind:value={to} />
			<div class="flex items-end gap-2 sm:col-span-2 lg:col-span-6">
				<Button type="submit" variant="primary" size="sm" data-testid="audit-apply-filters">
					Apply Filters
				</Button>
				<Button
					href="/config/audit-logs"
					variant="surface"
					size="sm"
					data-testid="audit-reset-filters"
				>
					Reset
				</Button>
				<span class="ms-auto text-xs text-surface-600 dark:text-surface-400">
					Showing {data.logs.length} of {data.total} record(s)
				</span>
			</div>
		</form>
	</AdminCard>

	<AdminCard class="overflow-hidden" data-testid="audit-logs-table">
		<div class="overflow-x-auto">
			<table class="w-full text-start text-sm">
				<thead
					class="border-b border-(--admin-border-default) bg-surface-500/10 text-xs uppercase tracking-wider text-(--admin-text-body)"
				>
					<tr>
						<th class="px-4 py-3 text-start">Time</th>
						<th class="px-4 py-3 text-start">Actor</th>
						<th class="px-4 py-3 text-start">Event</th>
						<th class="px-4 py-3 text-start">Action</th>
						<th class="px-4 py-3 text-start">IP</th>
						<th class="px-4 py-3 text-start">Result</th>
					</tr>
				</thead>
				<tbody class="divide-y divide-(--admin-border-default)">
					{#if data.logs.length === 0}
						<tr>
							<td
								colspan="6"
								class="px-4 py-10 text-center text-sm text-surface-600 dark:text-surface-400"
							>
								No audit log entries match the current filters.
							</td>
						</tr>
					{:else}
						{#each data.logs as row, idx (row._id ?? `${row.timestamp}-${idx}`)}
							<tr class="hover:bg-surface-500/10">
								<td
									class="whitespace-nowrap px-4 py-3 text-xs text-surface-600 dark:text-surface-400"
								>
									{row.timestamp ? formatDateTime(row.timestamp, systemLanguage) : '—'}
								</td>
								<td class="px-4 py-3">
									<div class="font-medium">{row.actorEmail || row.actorId || 'system'}</div>
									{#if row.actorEmail && row.actorId}
										<div class="text-xs text-surface-600 dark:text-surface-400">{row.actorId}</div>
									{/if}
								</td>
								<td class="whitespace-nowrap px-4 py-3">
									<Badge variant="surface">{row.eventType}</Badge>
								</td>
								<td class="px-4 py-3 max-w-md truncate" title={row.action}>
									{row.action || '—'}
								</td>
								<td
									class="whitespace-nowrap px-4 py-3 font-mono text-xs text-surface-600 dark:text-surface-400"
								>
									{row.ipAddress || '—'}
								</td>
								<td class="whitespace-nowrap px-4 py-3">
									<Badge
										variant={row.result === 'failure' || row.result === 'error'
											? 'error'
											: 'success'}
									>
										{row.result || 'success'}
									</Badge>
								</td>
							</tr>
						{/each}
					{/if}
				</tbody>
			</table>
		</div>

		{#if totalPages > 1}
			<div
				class="flex items-center justify-between border-t border-(--admin-border-default) px-4 py-3 text-xs"
			>
				<span>Page {data.page} of {totalPages}</span>
				<div class="flex items-center gap-2">
					{#if data.page > 1}
						<Button href={buildQueryUrl(data.page - 1)} variant="surface" size="sm">
							Previous
						</Button>
					{/if}
					{#if data.page < totalPages}
						<Button href={buildQueryUrl(data.page + 1)} variant="surface" size="sm">Next</Button>
					{/if}
				</div>
			</div>
		{/if}
	</AdminCard>
</AdminPageShell>
