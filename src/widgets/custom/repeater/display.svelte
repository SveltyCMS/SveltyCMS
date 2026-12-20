<script lang="ts">
	interface Props {
		field: unknown;
		value: unknown[];
	}

	let { value = [] }: Props = $props();
	import Badge from '@components/ui/badge.svelte';
	import { entrylist_items } from '@src/paraglide/messages';

	function summarizeItem(item: unknown): string {
		if (item === null || item === undefined) return '—';
		if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
			return String(item);
		}
		if (Array.isArray(item)) return `${item.length} ${entrylist_items()}`;
		if (typeof item === 'object') {
			const keys = Object.keys(item as Record<string, unknown>);
			if (keys.length === 0) return '{}';
			const preview = keys.slice(0, 3).join(', ');
			return keys.length > 3 ? `${preview}, … (${keys.length} keys)` : preview;
		}
		return String(item);
	}
</script>

<div class="text-sm">
	{#if value && Array.isArray(value) && value.length > 0}
		<Badge variant="secondary" size="sm">{value.length} {entrylist_items()}</Badge>
		<div class="mt-1 text-xs opacity-70 truncate max-w-50">
			{summarizeItem(value[0])}
		</div>
	{:else}
		<span class="opacity-50">—</span>
	{/if}
</div>
