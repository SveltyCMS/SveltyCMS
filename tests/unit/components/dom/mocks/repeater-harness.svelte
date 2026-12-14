<!--
@file tests/unit/components/dom/mocks/repeater-harness.svelte
@description Test harness binding a Repeater widget's value to observable state.
-->
<script lang="ts">
	import { untrack } from 'svelte';
	import RepeaterInput from '@widgets/custom/repeater/input.svelte';

	let { field, initial = [] }: { field: any; initial?: unknown[] } = $props();
	// Snapshot the initial prop once — later prop changes must not overwrite editor state.
	let value = $state<any[]>(untrack(() => initial));
</script>

<div data-testid="repeater-value">{JSON.stringify(value)}</div>
<RepeaterInput {field} bind:value />
