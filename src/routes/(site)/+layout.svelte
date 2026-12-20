<!--
@file src/routes/(site)/+layout.svelte
@component Root layout for the optional in-repo SvelteKit site starter.
-->

<script lang="ts">
	import SiteFooter from '@components/site/site-footer.svelte';
	import SiteHeader from '@components/site/site-header.svelte';
	import AnalyticsLoader from '@src/plugins/analytics/ui/analytics-loader.svelte';
	import { setThemeContext } from '@components/ui/theme-context.svelte';

	let { children, data } = $props();

	const activeTheme = $derived(
		data.activeTheme ?? {
			themeName: 'default',
			density: 'cozy',
			variant: 'bordered',
			customCss: undefined as string | undefined
		}
	);

	setThemeContext({
		id: 'site-starter',
		name: 'Site Starter',
		variant: 'elevated',
		density: 'cozy',
		themeName: 'default',
		role: 'editor'
	});
</script>

<svelte:head>
	{#if activeTheme.customCss}
		<svelte:element this={'style'}>
			{activeTheme.customCss}
		</svelte:element>
	{/if}
</svelte:head>

{#if data.siteStarterEnabled}
	<div
		data-admin-theme={activeTheme.themeName}
		data-density={activeTheme.density}
		class="flex min-h-screen flex-col bg-(--admin-bg-page) text-(--admin-text-body)"
	>
		<SiteHeader siteName={data.siteName ?? 'Site'} signedIn={data.signedIn} />
		<main class="flex-1">
			{@render children()}
		</main>
		<SiteFooter siteName={data.siteName ?? 'Site'} />
		{#if data.analytics}
			<AnalyticsLoader
				provider={data.analytics.provider as 'ga4' | 'plausible'}
				measurementId={data.analytics.measurementId}
				domain={data.analytics.domain}
			/>
		{/if}
	</div>
{:else}
	{@render children()}
{/if}
