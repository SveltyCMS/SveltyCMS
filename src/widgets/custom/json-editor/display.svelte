<!-- 
@file src/widgets/custom/json-editor/display.svelte
@component
**Read-only JSON Viewer**
-->

<script lang="ts">
	import type { FieldType } from './index';

	interface Props {
		compact?: boolean;
		field: FieldType;
		value: unknown;
	}

	let { value = null, compact = false }: Props = $props();

	const compactSummary = $derived.by(() => {
		if (value === null || value === undefined) return '—';
		if (Array.isArray(value)) return `${value.length} items`;
		if (typeof value === 'object') {
			const keys = Object.keys(value as Record<string, unknown>);
			return keys.length === 1 ? '1 key' : `${keys.length} keys`;
		}
		return String(value);
	});

	const displayValue = $derived(value ? JSON.stringify(value, null, 2) : 'null');
</script>

{#if compact}
	<span class="text-xs font-mono text-tertiary-600 dark:text-primary-400">
		{compactSummary}
	</span>
{:else}
	<div
		class="card p-4 bg-surface-900 text-tertiary-600 dark:text-primary-400 overflow-x-auto rounded"
	>
		<pre class="text-xs font-mono leading-relaxed"><code>{displayValue}</code></pre>
	</div>
{/if}
