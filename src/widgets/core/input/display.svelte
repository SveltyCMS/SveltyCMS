<!--
@file src/widgets/core/input/display.svelte
@component
**Text Input Widget Display Component**

Renders multilingual text content with automatic truncation for list views.
Part of the Three Pillars Architecture for widget system.

@example
<TextDisplay field={fieldDefinition} value={{ en: "Hello World", de: "Hallo Welt" }} />
Renders current language text with truncation for long content 

### Props
- `field: FieldType` - Widget field definition with translation settings
- `value: Record<string, string> | null | undefined` - Multilingual text object

### Features
- **Multilingual Display**: Shows text in current content language automatically
- **Smart Truncation**: Truncates text longer than 50 characters for list display
- **Tooltip Support**: Full text available on hover via the shared SystemTooltip (capped at 400 characters)
- **Language Awareness**: Respects field translation settings and content store
- **Fallback Handling**: Graceful handling of missing or null values
- **Performance Optimized**: Efficient text processing with `$derived.by()`
- **Responsive Design**: Optimized for both detail and list view contexts
-->

<script lang="ts">
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import { locale } from '@src/stores/locale-store.svelte';
	import { unwrapLocaleLayers } from '@utils/locale-map';
	import SystemTooltip from '@components/system/system-tooltip.svelte';
	import type { FieldType } from './';

	const {
		field,
		value
	}: { field: FieldType; value: string | Record<string, unknown> | null | undefined } = $props();
	// Determine the current language (uses store API from contentLanguage)
	const lang = $derived(
		field?.translated
			? locale.contentLanguage.toLowerCase()
			: ((publicEnv.DEFAULT_CONTENT_LANGUAGE as string) || 'en').toLowerCase()
	);

	const isTitleField = $derived(
		/^(title|name)$/i.test(String(field?.db_fieldName || field?.label || ''))
	);
	const emptyFallback = $derived(isTitleField ? 'Untitled' : '–');

	const fullText = $derived.by(() => {
		if (value === null || value === undefined) return emptyFallback;
		const unwrapped = unwrapLocaleLayers(value, lang);
		if (typeof unwrapped === 'string') {
			return unwrapped.trim() === '' ? emptyFallback : unwrapped;
		}
		if (typeof unwrapped === 'number' || typeof unwrapped === 'boolean') {
			return String(unwrapped);
		}
		return emptyFallback;
	});
	const isPlaceholder = $derived(isTitleField && fullText === 'Untitled');
	const shouldTruncate = $derived(
		typeof fullText === 'string' && fullText.length > 50 && !isPlaceholder
	);
	const displayText = $derived(shouldTruncate ? `${fullText.substring(0, 50)}...` : fullText);
	const tooltipText = $derived(fullText.length > 400 ? `${fullText.substring(0, 400)}…` : fullText);
</script>

<!-- Truncated text uses the shared SystemTooltip (not the native `title` bubble). Very long
     values (e.g. serialized JSON layouts) are capped so the tooltip stays readable. -->
{#snippet textSpan()}
	<span
		class={['truncate', isPlaceholder && 'italic']}
		style={isPlaceholder ? 'color: var(--admin-text-muted)' : undefined}
		aria-label={
			isPlaceholder
				? 'Untitled'
				: shouldTruncate
					? `${displayText} (truncated, full text: ${tooltipText})`
					: undefined
		}
	>
		{displayText}
	</span>
{/snippet}

{#if shouldTruncate}
	<SystemTooltip title={tooltipText} triggerClass="min-w-0 max-w-full">
		{@render textSpan()}
	</SystemTooltip>
{:else}
	{@render textSpan()}
{/if}
