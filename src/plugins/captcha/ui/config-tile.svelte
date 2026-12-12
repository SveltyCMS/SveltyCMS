<!--
  @file src/plugins/captcha/ui/config-tile.svelte
  @component
  **Config grid tile for the Spam Protection plugin.**
  Links to the plugin settings surface — no dedicated route.

  @props label, icon

  ### Features:
  - Native link tile with the shared config-grid surface
  - Logical properties for RTL/LTR
  - Accessible name derived from the plugin label
-->
<script lang="ts">
	import { CONFIG_TILE_CLASS } from '@components/ui/config-tile-classes';

	interface Props {
		label?: string;
		icon?: string;
	}

	let { label = 'Spam Protection', icon = 'mdi:shield-lock-outline' }: Props = $props();
</script>

<a
	href="/config/extensions"
	class={CONFIG_TILE_CLASS}
	aria-label={`Configure ${label}`}
	data-testid="captcha-config-tile"
>
	<iconify-icon
		{icon}
		class="text-3xl lg:text-4xl text-tertiary-500 dark:text-tertiary-400 transition-transform duration-300 group-hover:scale-110"
	></iconify-icon>

	<span
		class="w-full truncate text-sm font-medium uppercase tracking-wide text-surface-600 group-hover:text-tertiary-500 dark:text-primary-400 dark:group-hover:text-primary-400 lg:text-base"
	>
		{label}
	</span>
</a>
