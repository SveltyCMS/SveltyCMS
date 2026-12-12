<!--
  @file src/plugins/search/ui/config-tile.svelte
  @component
  **Config grid tile for Site Search.**
  Opens the Extensions → Plugins page, where the plugin settings form is rendered.
  @props pluginId, enabled, subtitle, pluginStates

  ### Features:
  - Native link (keyboard accessible, no bespoke click handler)
  - Shared config-tile chrome via `CONFIG_TILE_CLASS`
  - RTL-safe spacing and focus-visible ring from the shared class
-->
<script lang="ts">
	import { CONFIG_TILE_CLASS } from '@components/ui/config-tile-classes';

	interface Props {
		pluginId?: string;
		enabled?: boolean;
		subtitle?: string;
		/** Per-plugin state map forwarded by the config grid; lets the tile reflect its own state. */
		pluginStates?: Record<string, boolean>;
	}

	let {
		pluginId = 'search',
		enabled,
		subtitle = 'Published content · tenant-scoped',
		pluginStates
	}: Props = $props();

	const isEnabled = $derived(enabled ?? pluginStates?.[pluginId] ?? true);
</script>

<a
	href="/config/extensions"
	class="{CONFIG_TILE_CLASS} {isEnabled ? '' : 'pointer-events-none opacity-60 grayscale'}"
	aria-label="Open Site Search settings"
	aria-disabled={!isEnabled}
	data-plugin-id={pluginId}
>
	<iconify-icon
		icon="mdi:file-search-outline"
		class="text-3xl lg:text-4xl text-tertiary-600 dark:text-tertiary-400 transition-transform duration-300 group-hover:scale-110"
	></iconify-icon>

	<div class="flex flex-col items-center gap-1">
		<p
			class="w-full truncate text-sm font-medium uppercase tracking-wide text-surface-600 group-hover:text-tertiary-600 dark:text-primary-400 dark:group-hover:text-primary-400 lg:text-base"
		>
			Site Search
		</p>
		{#if subtitle}
			<p class="text-xs text-(--admin-text-muted) line-clamp-1 lg:line-clamp-2">{subtitle}</p>
		{/if}
	</div>
</a>
