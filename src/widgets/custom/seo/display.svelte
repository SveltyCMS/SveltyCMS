<!--
@file src/widgets/custom/seo/display.svelte
@component
**SEO Widget Display Component**

Displays SEO data as compact preview with focus keyword and accessibility tooltips.
Part of the Three Pillars Architecture for widget system.

@example
<SeoDisplay value={{ focusKeyword: "svelte cms", title: "Page Title", description: "Meta description" }} />
Renders: SEO icon + "Keyword: svelte cms" with hover tooltip showing full meta data 

### Props
- `value: SeoData | null | undefined` - SEO metadata object with title, description, and focus keyword

### Features
- **Compact Preview**: Focus keyword display with SEO icon for quick identification
- **Rich Tooltips**: Hover tooltips showing full title and description metadata
- **Iconify Integration**: Professional SEO icon from Tabler icon set
- **Null Handling**: Graceful fallback to "No SEO data" for missing information
- **Performance Optimized**: Efficient text derivation with `$derived.by()`
- **Accessibility**: Descriptive tooltips for screen readers and assistive technology
- **PostCSS Styling**: Modern CSS with flexbox layout and responsive design
- **Visual Hierarchy**: Consistent icon and text alignment for list contexts
-->

<script lang="ts">
	import { seo_display_tooltip } from '@src/paraglide/messages';
	import type { SeoData } from './types';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import { locale } from '@src/stores/locale-store.svelte';
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import { unwrapLocaleLayers } from '@utils/locale-map';

	const {
		field,
		value
	}: {
		field?: { translated?: boolean };
		value: SeoData | Record<string, SeoData> | null | undefined;
	} = $props();

	// The SEO widget is translated by default, so the stored value is usually a
	// `{ en: SeoData, de: SeoData }` locale map. Resolve it before reading the
	// keyword — otherwise every row rendered "No SEO data" (round-1 finding).
	const lang = $derived(
		(field?.translated
			? locale.contentLanguage
			: (publicEnv.DEFAULT_CONTENT_LANGUAGE as string) || 'en'
		)?.toLowerCase() || 'en'
	);
	const seo = $derived(unwrapLocaleLayers(value, lang) as SeoData | null | undefined);

	// Note: The score is not stored with the data, so we can't display it here.
	// A more advanced implementation might store the score, or we can just show the keyword.
	const displayText = $derived(seo?.focusKeyword ? `Keyword: ${seo.focusKeyword}` : 'No SEO data');
</script>

{#if seo}
	<SystemTooltip title={seo_display_tooltip({ title: seo.title, description: seo.description })}>
		<div class="inline-flex items-center gap-0.5 text-surface-600 dark:text-surface-100">
			<iconify-icon icon="tabler:seo" width="24" style="flex-shrink: 0"></iconify-icon>
			<span>{displayText}</span>
		</div>
	</SystemTooltip>
{:else}
	<span>–</span>
{/if}
