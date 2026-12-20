<!--
@file src/routes/(site)/+layout.svelte
@component Root layout for the optional in-repo SvelteKit site starter.
-->

<script lang="ts">
	import { browser } from '$app/env';
	import { untrack } from 'svelte';
	import SiteFooter from '@components/site/site-footer.svelte';
	import SiteHeader from '@components/site/site-header.svelte';
	import AnalyticsLoader from '@src/plugins/analytics/ui/analytics-loader.svelte';
	import { setThemeContext } from '@components/ui/theme-context.svelte';
	import { sanitizeCss } from '@utils/theme-merge';

	let { children, data } = $props();

	const activeTheme = $derived(
		data.activeTheme ?? {
			themeName: 'default',
			density: 'cozy' as const,
			variant: 'bordered' as const,
			customCss: undefined as string | undefined
		}
	);
	const safeCustomCss = $derived(sanitizeCss(activeTheme.customCss));

	const theme = setThemeContext(
		untrack(() => ({
			id: 'site-starter',
			name: 'Site Starter',
			variant: activeTheme.variant,
			density: activeTheme.density,
			themeName: activeTheme.themeName,
			customCss: safeCustomCss,
			role: 'editor'
		}))
	);

	$effect(() => {
		theme.themeName = activeTheme.themeName;
		theme.density = activeTheme.density;
		theme.variant = activeTheme.variant;
		theme.customCss = safeCustomCss;
	});

	$effect(() => {
		if (!browser || !data.siteStarterEnabled) return;
		const root = document.documentElement;
		const tokens: Record<string, string> = {
			'--admin-spacing-scale': String(theme.spacingScale),
			'--admin-density': String(theme.densityScale),
			'--admin-radius-base': theme.radiusBase,
			'--admin-radius-card': theme.radiusCard,
			'--admin-radius-input': theme.radiusInput,
			'--admin-radius-button': theme.radiusButton
		};
		for (const [key, value] of Object.entries(tokens)) {
			if (value != null && value !== 'undefined') root.style.setProperty(key, value);
		}
		root.setAttribute('data-admin-theme', theme.themeName);
		root.setAttribute('data-density', theme.density);
		root.setAttribute('data-variant', theme.variant);

		return () => {
			for (const key of Object.keys(tokens)) root.style.removeProperty(key);
			root.removeAttribute('data-admin-theme');
			root.removeAttribute('data-density');
			root.removeAttribute('data-variant');
		};
	});
</script>

<svelte:head>
	{#if safeCustomCss}
		<svelte:element this={'style'}>
			{safeCustomCss}
		</svelte:element>
	{/if}
</svelte:head>

{#if data.siteStarterEnabled}
	<div
		data-admin-theme={activeTheme.themeName}
		data-density={activeTheme.density}
		data-variant={activeTheme.variant}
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
