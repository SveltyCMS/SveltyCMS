<!--
@file src/routes/(app)/plugin/[...path]/+page.svelte
@component Plugin-contributed admin page — resolves the lazy component by page id
and renders it inside the admin shell with server props.
-->

<script lang="ts">
	import '@src/plugins/client';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import Loader from '@components/ui/loader.svelte';
	import { pluginPageRegistry } from '@src/plugins/plugin-page-registry.svelte.ts';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import {
		plugin_aria_loading,
		plugin_page_failed_to_load,
		plugin_page_not_found
	} from '@src/paraglide/messages';
	import type { PageData } from './$types';

	const { data }: { data: PageData } = $props();

	const pageDef = $derived(pluginPageRegistry.getById(data.pageId));

	// Memoized loader — calling pageDef.component() inside {#await} returns a new
	// promise per parent re-render and remounts the plugin page in a loop.
	const loader = memoizeLazyLoader(() => pageDef?.component() ?? Promise.resolve({}));
</script>

<AdminPageShell
	title={data.title ?? 'Plugin'}
	icon="mdi:puzzle"
	showBackButton={true}
	backUrl="/config"
>
	{#if pageDef}
		<svelte:boundary>
			{const Component = await loader()}
			{#if Component.default}
				<Component.default {...data.props} />
			{:else}
				<Component {...data.props} />
			{/if}
			{#snippet pending()}
				<Loader variant="card" height="h-40" ariaLabel={plugin_aria_loading()} />
			{/snippet}
			{#snippet failed(error)}
				<div
					class="rounded border border-error-500/50 bg-error-500/10 p-4 text-sm text-error-600 dark:bg-error-900/10 dark:text-error-500"
					role="alert"
				>
					<strong>{plugin_page_failed_to_load({ id: pageDef.id })}</strong>
					{error instanceof Error ? error.message : String(error)}
				</div>
			{/snippet}
		</svelte:boundary>
	{:else}
		<div class="p-8 text-center text-sm text-surface-500" data-testid="plugin-page-missing">
			{plugin_page_not_found()}
		</div>
	{/if}
</AdminPageShell>
