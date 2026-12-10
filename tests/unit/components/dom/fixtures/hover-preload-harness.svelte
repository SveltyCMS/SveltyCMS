<!--
@file tests/unit/components/dom/fixtures/hover-preload-harness.svelte
@component Minimal harness running `createEntryListHoverPreload` in a Svelte component context.
-->
<script lang="ts">
	import { createEntryListHoverPreload } from '@components/collection-display/entry-list-hover-preload.svelte';
	import type { CollectionEntry } from '@src/content/types';

	interface Props {
		collectionId?: string | null;
		initialTableData?: CollectionEntry[];
		mode?: string;
		pathname?: string;
		canWarmCache?: boolean;
	}

	let {
		collectionId = 'col-1',
		initialTableData = [],
		mode = 'view',
		pathname = '/en/posts',
		canWarmCache = true
	}: Props = $props();

	let refreshCount = $state(0);
	const tableData = $derived(
		refreshCount === 0
			? initialTableData
			: [...initialTableData, { _id: `entry-extra-${refreshCount}` }]
	);

	createEntryListHoverPreload({
		getCollectionId: () => collectionId,
		getTableData: () => tableData,
		getMode: () => mode,
		getPathname: () => pathname,
		getCanWarmCache: () => canWarmCache
	});
</script>

<button type="button" data-testid="refresh-rows" onclick={() => refreshCount++}> Refresh </button>
