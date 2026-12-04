<!--
@file src/components/system/icons/svelty-cms-logo-full.svelte
@component
**Dynamic SveltyCMS_LogoFull component**
-->

<script lang="ts">
	//ParaglideJS

	import SiteName from '@src/components/site-name.svelte';
	import { logo_slogan } from '@src/paraglide/messages';
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import Logo from './svelty-cms-logo.svelte';

	interface Props {
		siteName?: string;
	}

	const { siteName: propSiteName }: Props = $props();

	// Slogan resolution: an admin-set `SITE_SLOGAN` public setting wins; a blank value
	// (the seeded default) falls back to the translated `logo_slogan` catalog message.
	// Both branches resolve identically during SSR and hydration — `publicEnv` is empty on
	// the server, so SSR uses the translation and a custom value only appears in the
	// post-mount update, never as a hydration swap. No hardcoded literal fallback: the old
	// `'Content made simple'` string matched neither the EN nor any translated value.
	const slogan = $derived(publicEnv.SITE_SLOGAN || logo_slogan());
	const siteName = $derived(propSiteName || publicEnv.SITE_NAME || 'SveltyCMS');

	// Scale typography by site name length so custom brand names like "Audit Journal"
	// fit cleanly inside the 170px badge without premature ellipsis.
	const siteNameClass = $derived.by(() => {
		const len = siteName.trim().length;
		if (len <= 10) return '-mt-2 text-3xl leading-none';
		if (len <= 14) return '-mt-1 text-xl leading-tight';
		if (len <= 20) return '-mt-0.5 text-base leading-tight';
		return 'mt-0 text-sm leading-tight line-clamp-2 wrap-break-word';
	});
</script>

<!-- CSS Logo - Removed <a> tag to prevent navigation interference -->
<!-- The logo is in normal flow so its parent owns placement; the layers inside centre
	 with physical insets (a logical `inset-s-1/2` plus `-translate-x-1/2` is applied
	 twice in RTL and pulls every layer one width off-centre). -->
<div class="relative flex h-42.5 w-42.5 items-center justify-center rounded-full bg-white">
	<!-- Red circle -->
	<svg aria-hidden="true" width="160" height="160" class="absolute inset-0 m-auto h-40 w-40">
		<circle
			cx="80"
			cy="80"
			r="75"
			stroke-width="2"
			stroke-dasharray="191 191"
			stroke-dashoffset="191"
			transform="rotate(51.5, 80, 80)"
			class="fill-none stroke-error-500"
		/>

		<circle
			cx="80"
			cy="80"
			r="75"
			stroke-width="2"
			stroke-dasharray="191 191"
			stroke-dashoffset="191"
			transform="rotate(231.5, 80, 80)"
			class="fill-none stroke-error-500"
		/>
	</svg>

	<!-- Black circle -->
	<svg aria-hidden="true" width="170" height="170" class="absolute inset-0 m-auto h-42.5 w-42.5">
		<circle
			cx="85"
			cy="85"
			r="80"
			stroke-width="2"
			stroke-dasharray="205 205"
			stroke-dashoffset="205"
			transform="rotate(50, 85, 85)"
			class="fill-none stroke-black"
		/>
		<circle
			cx="85"
			cy="85"
			r="80"
			stroke-width="2"
			stroke-dasharray="205 205"
			stroke-dashoffset="205"
			transform="rotate(230, 85, 85)"
			class="fill-none stroke-black"
		/>
	</svg>

	<div
		class="absolute inset-x-0 top-17.5 flex w-full -translate-y-1/2 flex-col items-center justify-center text-center"
	>
		<!-- Logo -->
		<Logo fill="red" className="w-14 h-14" />

		<!-- PUBLIC SITENAME — scales to fit inside the 170px badge without premature ellipsis. -->
		<div class="w-full max-w-full overflow-hidden px-2 font-bold {siteNameClass}" title={siteName}>
			<SiteName {siteName} highlight="CMS" textClass="block text-center text-surface-900" />
		</div>
		<!-- Slogan -->
		<div class="mt-0.5 max-w-35 truncate text-[13px] font-bold text-surface-600" title={slogan}>
			{slogan}
		</div>
	</div>
</div>
