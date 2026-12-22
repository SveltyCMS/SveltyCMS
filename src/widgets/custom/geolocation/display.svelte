<!--
@file src/widgets/custom/geolocation/display.svelte
@component
**Read-only coordinate display**
-->

<script lang="ts">
	import { widget_geo_view_map, widget_geo_no_location } from '@src/paraglide/messages';
	import type { FieldType } from './index';
	import type { GeoPoint } from './types';

	interface Props {
		field: FieldType;
		value: GeoPoint | null | undefined;
	}

	let { value = null }: Props = $props();
</script>

<div class="flex items-center gap-2 text-sm text-(--admin-text-muted)">
	<iconify-icon
		icon="mdi:map-marker"
		class="text-tertiary-500 dark:text-primary-500"
	></iconify-icon>
	{#if value && value.coordinates}
		<span class="font-mono">
			{value.coordinates[1].toFixed(6)}, {value.coordinates[0].toFixed(6)}
		</span>
		<a
			href="https://www.google.com/maps/search/?api=1&query={value.coordinates[1]},{value
				.coordinates[0]}"
			target="_blank"
			rel="noopener noreferrer"
			class="text-[10px] font-semibold h-6 px-2.5 rounded bg-tertiary-500/10 hover:bg-tertiary-500/20 text-tertiary-600 dark:bg-primary-500/10 dark:hover:bg-primary-500/20 dark:text-primary-500 flex items-center justify-center transition-colors"
		>
			{widget_geo_view_map()}
		</a>
	{:else}
		<span class="italic text-surface-400">{widget_geo_no_location()}</span>
	{/if}
</div>
