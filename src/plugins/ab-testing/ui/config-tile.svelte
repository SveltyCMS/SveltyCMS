<!--
  @file src/plugins/ab-testing/ui/config-tile.svelte
  @component
  **Config grid tile for A/B Testing.**
  Opens the plugin workspace overlay — no dedicated route.
  @props pluginId, enabled, subtitle

  ### Features:
  - Slot-driven launcher (plugin_workspace overlay)
  - Keyboard-accessible button with focus-visible ring
  - RTL-aware badge placement
-->
<script lang="ts">
	import { pluginWorkspace } from '@stores/plugin-workspace.svelte';
	import { CONFIG_TILE_CLASS } from '@components/ui/config-tile-classes';

	interface Props {
		pluginId?: string;
		enabled?: boolean;
		subtitle?: string;
	}

	let {
		pluginId = 'ab-testing',
		enabled = true,
		subtitle = 'Always-valid experiments'
	}: Props = $props();

	function openWorkspace() {
		if (enabled) pluginWorkspace.open(pluginId);
	}
</script>

<button
	type="button"
	onclick={openWorkspace}
	class="{CONFIG_TILE_CLASS} {enabled ? '' : 'pointer-events-none opacity-60 grayscale'}"
	aria-label="Open A/B Testing"
	aria-disabled={!enabled}
>
	<span
		class="preset-tonal-surface absolute top-1.5 inset-e-1.5 z-10 rounded-full px-2 py-0.5 text-xs font-medium shadow-sm"
	>
		Beta
	</span>

	<iconify-icon
		icon="mdi:ab-testing"
		class="text-3xl lg:text-4xl text-tertiary-600 dark:text-tertiary-400 transition-transform duration-300 group-hover:scale-110"
	></iconify-icon>

	<div class="flex flex-col items-center gap-1">
		<p
			class="w-full truncate text-sm font-medium uppercase tracking-wide text-surface-600 group-hover:text-tertiary-600 dark:text-primary-400 dark:group-hover:text-primary-400 lg:text-base"
		>
			A/B Testing
		</p>
		{#if subtitle}
			<p class="text-xs text-(--admin-text-muted) line-clamp-1 lg:line-clamp-2">{subtitle}</p>
		{/if}
	</div>
</button>
