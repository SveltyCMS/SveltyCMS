<!--
  @file src/plugins/forms/ui/config-tile.svelte
  @component
  **Config grid tile for the Forms plugin.**
  Opens the slot-driven admin workspace — no dedicated route.

  @props pluginId, enabled, subtitle

  ### Features:
  - Slot-driven launcher (plugin_workspace overlay)
  - Keyboard-accessible button with focus-visible ring
  - Logical properties for RTL/LTR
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
		pluginId = 'forms',
		enabled = true,
		subtitle = 'Secure form definitions'
	}: Props = $props();

	function openWorkspace() {
		if (enabled) pluginWorkspace.open(pluginId);
	}
</script>

<button
	type="button"
	onclick={openWorkspace}
	class="{CONFIG_TILE_CLASS} {enabled ? '' : 'pointer-events-none opacity-60 grayscale'}"
	aria-label="Open Forms"
	aria-disabled={!enabled}
>
	<iconify-icon
		icon="mdi:form-select"
		class="text-3xl lg:text-4xl text-tertiary-500 dark:text-tertiary-400 transition-transform duration-300 group-hover:scale-110"
	></iconify-icon>

	<div class="flex flex-col items-center gap-1">
		<p
			class="w-full truncate text-sm font-medium uppercase tracking-wide text-surface-500 group-hover:text-tertiary-500 dark:text-primary-400 dark:group-hover:text-primary-400 lg:text-base"
		>
			Forms
		</p>
		{#if subtitle}
			<p class="text-xs text-(--admin-text-muted) line-clamp-1 lg:line-clamp-2">{subtitle}</p>
		{/if}
	</div>
</button>
