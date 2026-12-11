<!--
@file src/components/system/builder/field-picker.svelte
@description Component for selecting a field from the fields of a selected collection
-->

<script lang="ts">
	import { collections } from '@src/stores/collection-store.svelte';
	import Select from '@components/ui/select.svelte';

	interface Props {
		collection?: string;
		value?: string;
	}

	let { value = $bindable(''), collection = '' }: Props = $props();

	// Get fields for the selected collection
	const selectedCollection = $derived(
		Object.values(collections.all).find((c) => c.name === collection)
	);
	const fieldNames = $derived(
		((selectedCollection?.fields ?? []) as unknown as Array<{ db_fieldName?: string }>)
			.map((f) => f.db_fieldName)
			.filter((name): name is string => typeof name === 'string' && name.length > 0)
	);
	const fieldOptions = $derived(fieldNames.map((name) => ({ value: name, label: name })));
</script>

<div class="m-1 flex max-w-full items-center justify-between gap-2">
	<Select
		bind:value
		label="Display Field"
		class="grow"
		placeholder="Select a field"
		options={fieldOptions}
		disabled={!collection}
	/>
</div>
