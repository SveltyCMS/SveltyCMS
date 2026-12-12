<!--
@file src/components/site/ab-exposure.svelte
@component
Invisible exposure beacon for the public site's A/B render path.

Render it only when the loader returned `data.abVariant`. The component posts
the placement to the assign route once per experiment per session; it renders
no markup and never blocks the page.

@props variant — server-resolved variant (experimentId + placement)
-->
<script lang="ts">
	import { recordAbExposure } from '@components/site/ab-exposure';
	import type { SiteAbVariant } from '@src/services/site/types';

	interface Props {
		variant: SiteAbVariant;
	}

	let { variant }: Props = $props();

	$effect(() => {
		// `$effect` runs only in the browser. The helper is idempotent, so a
		// navigation or prop replacement cannot double-count an exposure, and
		// the request is fire-and-forget (`void`) so rendering is never blocked.
		const placement = variant.placement;
		if (!placement) return;
		void recordAbExposure({ placement, experimentId: variant.experimentId });
	});
</script>
