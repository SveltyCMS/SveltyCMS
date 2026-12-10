<!--
@file src/components/collection-display/review-diff-panel.svelte
@component
@description Side-by-side comparison of previous revision vs proposed entry data for read-only review mode.
Features:
- Compares previous revision snapshot against current proposed entry fields.
- Displays changed fields in a responsive two-column (Previous vs Proposed) layout.
@props
- `fields`: Collection field definitions.
- `currentEntry`: Proposed entry record.
- `previousRevision`: Latest previous revision record (if available).
- `contentLanguage`: Active content language code.
-->
<script lang="ts">
	import { getFieldName } from '@utils/schema/field-utils';
	import type { FieldDefinition } from '@src/content/types';

	interface Props {
		fields: FieldDefinition[];
		currentEntry: Record<string, unknown> | null;
		previousRevision: Record<string, unknown> | null;
		contentLanguage: string;
	}

	const { fields, currentEntry, previousRevision, contentLanguage }: Props = $props();

	function extractFieldValue(
		record: Record<string, unknown> | null | undefined,
		fieldName: string
	): unknown {
		if (!record) return undefined;
		const source =
			record.data && typeof record.data === 'object'
				? (record.data as Record<string, unknown>)
				: record;
		const raw = source[fieldName];
		if (
			raw &&
			typeof raw === 'object' &&
			!Array.isArray(raw) &&
			contentLanguage in (raw as Record<string, unknown>)
		) {
			return (raw as Record<string, unknown>)[contentLanguage];
		}
		return raw;
	}

	function formatValue(val: unknown): string {
		if (val === undefined || val === null || val === '') return '—';
		if (typeof val === 'string') return val;
		if (typeof val === 'number' || typeof val === 'boolean') return String(val);
		try {
			return JSON.stringify(val, null, 2);
		} catch {
			return String(val);
		}
	}

	const changedFields = $derived.by(() => {
		if (!currentEntry || !previousRevision) return [];
		const diffs: Array<{ name: string; label: string; previous: string; proposed: string }> = [];
		for (const field of fields) {
			const name = getFieldName(field as Parameters<typeof getFieldName>[0]);
			if (!name) continue;
			const prevFormatted = formatValue(extractFieldValue(previousRevision, name));
			const propFormatted = formatValue(extractFieldValue(currentEntry, name));
			if (prevFormatted !== propFormatted) {
				diffs.push({
					name,
					label: (field as { label?: string }).label || name,
					previous: prevFormatted,
					proposed: propFormatted
				});
			}
		}
		return diffs;
	});
</script>

<section
	aria-label="Review changes comparison"
	class="rounded-lg border border-surface-500/30 bg-surface-500/10 p-4"
>
	<div class="mb-3 flex items-center justify-between gap-2">
		<h2 class="text-sm font-semibold text-surface-900 dark:text-surface-100">
			Changes Under Review (Previous vs Proposed)
		</h2>
		<span class="text-xs text-surface-500 dark:text-surface-400">
			{changedFields.length} changed {changedFields.length === 1 ? 'field' : 'fields'}
		</span>
	</div>

	{#if !previousRevision}
		<p class="text-xs text-surface-500 dark:text-surface-400">
			No previous revision available for comparison.
		</p>
	{:else if changedFields.length === 0}
		<p class="text-xs text-surface-500 dark:text-surface-400">
			No field differences detected compared to the previous revision.
		</p>
	{:else}
		<div class="space-y-2.5">
			{#each changedFields as diff (diff.name)}
				<div class="rounded-md border border-surface-500/20 bg-surface-500/10 p-2.5">
					<div class="mb-1.5 text-xs font-medium text-surface-600 dark:text-surface-400">
						{diff.label}
					</div>
					<div class="grid grid-cols-1 gap-2 md:grid-cols-2">
						<div class="rounded border border-error-500/30 bg-error-500/10 p-2 text-xs text-start">
							<div class="mb-1 font-semibold text-error-500 dark:text-error-400">Previous</div>
							<pre class="whitespace-pre-wrap wrap-break-word font-sans">{diff.previous}</pre>
						</div>
						<div
							class="rounded border border-success-500/30 bg-success-500/10 p-2 text-xs text-start"
						>
							<div class="mb-1 font-semibold text-success-500 dark:text-success-400">Proposed</div>
							<pre class="whitespace-pre-wrap wrap-break-word font-sans">{diff.proposed}</pre>
						</div>
					</div>
				</div>
			{/each}
		</div>
	{/if}
</section>
