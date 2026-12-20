<!--
@file src/routes/(app)/config/collectionbuilder/[action]/[...contentPath]/tabs/collection-widget/form-preview.svelte
@component
**Interactive Live Entry Form Preview for Collection Builder**

Simulates the real authoring form for the configured collection schema, allowing
creators to test-drive their field layouts, validation badges, and responsive wrapping
before saving to the database.

### Props:
- `items`: WidgetListItem[] (configured field instances)
- `collectionName`: string
- `collectionIcon`: string
- `collectionDescription`: string

### Features:
- Device viewport toggling: Desktop (100%), Tablet (768px), Mobile (390px)
- Sample data generation ("Fill Sample Data" / "Reset")
- Realistic field inputs matching field width options (1/2, 1/3, 2/3, full)
- Accessible labels, help text, placeholders, and required indicators
- WCAG 2.2 AA / WCAG 3.0 compliant with token-based focus rings
-->

<script lang="ts">
	import Button from '@src/components/ui/button.svelte';
	import HelpIcon from '@src/components/ui/help-icon.svelte';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import {
		builder_required,
		common_clear,
		common_desktop,
		common_mobile,
		common_tablet,
		preview_bold,
		preview_browse,
		preview_bullet_list,
		preview_create_new,
		preview_desktop_aria,
		preview_draft,
		preview_drag_drop_part1,
		preview_fill_sample,
		preview_fill_sample_tip,
		preview_italic,
		preview_link,
		preview_mobile_aria,
		preview_no_fields,
		preview_no_fields_hint,
		preview_required_if_badge,
		preview_responsive_aria,
		preview_save_entry,
		preview_supports_files,
		preview_tablet_aria,
		preview_viewport_label
	} from '@src/paraglide/messages';
	import type { FieldInstance } from '@src/content/types';
	import { evaluateCondition } from '@src/widgets/desugar-field';
	import { nowISODateString } from '@utils/date';

	type WidgetListItem = FieldInstance & { id: number; _dragId: string };

	let {
		items = [],
		collectionName = 'Collection',
		collectionIcon = 'mdi:widgets',
		collectionDescription = ''
	}: {
		items: WidgetListItem[];
		collectionName?: string;
		collectionIcon?: string;
		collectionDescription?: string;
	} = $props();

	type ViewportSize = 'desktop' | 'tablet' | 'mobile';
	let viewport = $state<ViewportSize>('desktop');
	let sampleValues = $state<Record<string, any>>({});
	let activePreviewTab = $state<string>('');

	// Extract unique tabs across configured fields
	const formTabs = $derived.by(() => {
		const tabs: string[] = [];
		for (const item of items) {
			const t = ((item as { tab?: string }).tab || '').trim();
			if (t && !tabs.includes(t)) {
				tabs.push(t);
			}
		}
		return tabs;
	});

	// Keep activePreviewTab synchronized
	$effect(() => {
		if (formTabs.length > 0) {
			if (!activePreviewTab || !formTabs.includes(activePreviewTab)) {
				activePreviewTab = formTabs[0];
			}
		} else {
			activePreviewTab = '';
		}
	});

	// Filter items by active tab (if any tabs defined)
	const displayedItems = $derived.by(() => {
		if (formTabs.length === 0) return items;
		return items.filter((item) => {
			const itemTab = ((item as { tab?: string }).tab || '').trim();
			return itemTab === activePreviewTab || (!itemTab && activePreviewTab === formTabs[0]);
		});
	});

	const viewportWidthClass = $derived.by(() => {
		switch (viewport) {
			case 'mobile':
				return 'max-w-[390px]';
			case 'tablet':
				return 'max-w-[768px]';
			case 'desktop':
			default:
				return 'w-full max-w-4xl';
		}
	});

	function getColSpanClass(width?: string | number): string {
		switch (String(width ?? '')) {
			case '1/2':
				return 'col-span-12 sm:col-span-6';
			case '1/3':
				return 'col-span-12 sm:col-span-4';
			case '2/3':
				return 'col-span-12 sm:col-span-8';
			case '1/4':
				return 'col-span-12 sm:col-span-3';
			case 'full':
			default:
				return 'col-span-12';
		}
	}

	function fillSampleData() {
		const mock: Record<string, any> = {};
		for (const item of items) {
			const key = item.db_fieldName || `field_${item.id}`;
			const widgetKey = (
				(item.widget as { key?: string })?.key ||
				(item.widget as { Name?: string })?.Name ||
				''
			).toLowerCase();

			if (widgetKey.includes('number') || widgetKey.includes('currency')) {
				mock[key] = 42;
			} else if (
				widgetKey.includes('check') ||
				widgetKey.includes('bool') ||
				widgetKey.includes('switch')
			) {
				mock[key] = true;
			} else if (widgetKey.includes('date')) {
				mock[key] = nowISODateString().slice(0, 10);
			} else if (widgetKey.includes('slug')) {
				mock[key] = 'sample-entry-slug';
			} else if (widgetKey.includes('email')) {
				mock[key] = 'editor@sveltycms.com';
			} else if (
				widgetKey.includes('rich') ||
				widgetKey.includes('markdown') ||
				widgetKey.includes('text')
			) {
				mock[key] =
					`Sample content for ${item.label || 'this field'}. Exploring rich text preview features in SveltyCMS.`;
			} else {
				mock[key] = `Sample ${item.label || 'value'}`;
			}
		}
		sampleValues = mock;
	}

	function clearSampleData() {
		sampleValues = {};
	}
</script>

<div
	class="flex h-full flex-col bg-surface-500/10 dark:bg-surface-900/20 p-4 sm:p-6"
	data-testid="live-form-preview"
>
	<!-- Preview Top Toolbar -->
	<div
		class="mb-6 flex flex-wrap items-center justify-between gap-3 rounded border border-(--admin-border-default) bg-(--admin-bg-card) p-3 shadow-2xs"
	>
		<!-- Left: Viewport Switcher -->
		<div class="flex items-center gap-1">
			<span class="me-2 text-xs font-semibold text-(--admin-text-muted)">
				{preview_viewport_label()}
			</span>
			<div
				class="flex items-center rounded border border-surface-500/30 bg-surface-500/10 p-0.5 dark:border-surface-500/40"
				role="group"
				aria-label={preview_responsive_aria()}
			>
				<SystemTooltip title={preview_desktop_aria()} role={null} tabindex={null}>
					<Button
						type="button"
						variant="transparent"
						size="sm"
						class="h-auto! gap-1.5! px-2.5! py-1! text-xs! font-medium! {viewport === 'desktop'
							? 'bg-(--admin-bg-card) font-bold! text-tertiary-600 shadow-xs dark:text-primary-400'
							: 'text-(--admin-text-muted) hover:text-(--admin-text-body) dark:text-(--admin-text-muted)'}"
						onclick={() => (viewport = 'desktop')}
						aria-label={preview_desktop_aria()}
					>
						<iconify-icon icon="mdi:monitor" width="16"></iconify-icon>
						<span class="hidden sm:inline">{common_desktop()}</span>
					</Button>
				</SystemTooltip>
				<SystemTooltip title={preview_tablet_aria()} role={null} tabindex={null}>
					<Button
						type="button"
						variant="transparent"
						size="sm"
						class="h-auto! gap-1.5! px-2.5! py-1! text-xs! font-medium! {viewport === 'tablet'
							? 'bg-(--admin-bg-card) font-bold! text-tertiary-600 shadow-xs dark:text-primary-400'
							: 'text-(--admin-text-muted) hover:text-(--admin-text-body) dark:text-(--admin-text-muted)'}"
						onclick={() => (viewport = 'tablet')}
						aria-label={preview_tablet_aria()}
					>
						<iconify-icon icon="mdi:tablet" width="16"></iconify-icon>
						<span class="hidden sm:inline">{common_tablet()}</span>
					</Button>
				</SystemTooltip>
				<SystemTooltip title={preview_mobile_aria()} role={null} tabindex={null}>
					<Button
						type="button"
						variant="transparent"
						size="sm"
						class="h-auto! gap-1.5! px-2.5! py-1! text-xs! font-medium! {viewport === 'mobile'
							? 'bg-(--admin-bg-card) font-bold! text-tertiary-600 shadow-xs dark:text-primary-400'
							: 'text-(--admin-text-muted) hover:text-(--admin-text-body) dark:text-(--admin-text-muted)'}"
						onclick={() => (viewport = 'mobile')}
						aria-label={preview_mobile_aria()}
					>
						<iconify-icon icon="mdi:cellphone" width="16"></iconify-icon>
						<span class="hidden sm:inline">{common_mobile()}</span>
					</Button>
				</SystemTooltip>
			</div>
		</div>

		<!-- Right: Data Generator Actions -->
		<div class="flex items-center gap-2">
			<SystemTooltip title={preview_fill_sample_tip()} role={null} tabindex={null}>
				<Button
					variant="secondary"
					size="sm"
					onclick={fillSampleData}
					leadingIcon="mdi:auto-fix"
					class="text-xs"
				>
					{preview_fill_sample()}
				</Button>
			</SystemTooltip>
			{#if Object.keys(sampleValues).length > 0}
				<Button
					variant="ghost"
					size="sm"
					onclick={clearSampleData}
					leadingIcon="mdi:refresh"
					class="text-xs"
				>
					{common_clear()}
				</Button>
			{/if}
		</div>
	</div>

	<!-- Interactive Simulation Canvas -->
	<div class="flex flex-1 items-start justify-center overflow-auto pb-8">
		<div
			class="{viewportWidthClass} rounded border border-(--admin-border-default) bg-(--admin-bg-card) p-6 shadow-md transition-all duration-300"
		>
			<!-- Simulated Form Header -->
			<div class="mb-6 border-b border-surface-500/20 pb-4 dark:border-surface-500/30">
				<div class="flex items-center justify-between">
					<div class="flex items-center gap-3">
						<div
							class="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-surface-500/30 bg-tertiary-500/10 text-tertiary-600 dark:border-surface-500/40 dark:bg-surface-800 dark:text-primary-500"
						>
							<iconify-icon icon={collectionIcon || 'mdi:widgets'} width="22"></iconify-icon>
						</div>
						<div>
							<h3 class="text-lg font-bold text-(--admin-text-body)">
								{preview_create_new({ name: collectionName || 'Entry' })}
							</h3>
							{#if collectionDescription}
								<p class="text-xs text-(--admin-text-muted)">
									{collectionDescription}
								</p>
							{/if}
						</div>
					</div>
					<div class="flex items-center gap-2">
						<span
							class="rounded-full border border-warning-500/30 bg-warning-500/10 px-2.5 py-0.5 text-xs font-semibold text-warning-500"
						>
							{preview_draft()}
						</span>
						<Button variant="primary" size="sm" disabled class="opacity-60 text-xs">
							{preview_save_entry()}
						</Button>
					</div>
				</div>
			</div>

			<!-- Tab Switcher (if multiple tabs exist) -->
			{#if formTabs.length > 0}
				<div
					class="mb-6 flex items-center gap-1.5 border-b border-surface-500/20 pb-3 overflow-x-auto"
					role="tablist"
				>
					{#each formTabs as tabName (tabName)}
						<button
							type="button"
							role="tab"
							aria-selected={activePreviewTab === tabName}
							class="px-3 py-1.5 rounded text-xs font-semibold transition-colors {activePreviewTab ===
							tabName
								? 'bg-tertiary-500/10 text-tertiary-600 dark:bg-primary-500/10 dark:text-primary-400 border border-tertiary-500/30 dark:border-primary-500/40'
								: 'text-(--admin-text-muted) hover:text-(--admin-text-body) hover:bg-surface-500/10'}"
							onclick={() => (activePreviewTab = tabName)}
						>
							<iconify-icon icon="mdi:tab" width="14" class="inline me-1"></iconify-icon>
							{tabName}
						</button>
					{/each}
				</div>
			{/if}

			<!-- Empty State -->
			{#if items.length === 0}
				<div class="py-12 text-center">
					<iconify-icon
						icon="mdi:playlist-remove"
						width="48"
						class="mx-auto mb-2 text-(--admin-text-muted)"
					></iconify-icon>
					<h4 class="text-base font-semibold text-(--admin-text-muted)">
						{preview_no_fields()}
					</h4>
					<p class="text-xs text-(--admin-text-muted) mt-1">
						{preview_no_fields_hint()}
					</p>
				</div>
			{:else}
				<!-- Simulated Fields Form Grid -->
				<form onsubmit={(e) => e.preventDefault()} class="grid grid-cols-12 gap-5">
					{#each displayedItems as item, idx (item._dragId)}
						{const isVisible = $derived(evaluateCondition((item as any).showIf, sampleValues))}
						{#if isVisible}
							{const colSpan = $derived(getColSpanClass(item.width))}
							{const key = $derived(item.db_fieldName || `field_${item.id}`)}
							{const placeholder = $derived(
								typeof item.placeholder === 'string' ? item.placeholder : ''
							)}
							{const isRequired = $derived(
								item.required || evaluateCondition((item as any).requiredIf, sampleValues)
							)}
							{const currentSection = $derived(
								((item as { section?: string }).section || '').trim()
							)}
							{const prevSection = $derived(
								idx > 0
									? ((displayedItems[idx - 1] as { section?: string }).section || '').trim()
									: ''
							)}
							{const isNewSection = $derived(currentSection && currentSection !== prevSection)}
							{const widgetKey = $derived(
								(
									(item.widget as { key?: string })?.key ||
									(item.widget as { Name?: string })?.Name ||
									'input'
								).toLowerCase()
							)}

							{#if isNewSection}
								<div
									class="col-span-12 mt-2 pt-3 border-t border-(--admin-border-default) first:mt-0 first:pt-0 first:border-0"
								>
									<h4
										class="text-xs font-bold uppercase tracking-wider text-tertiary-600 dark:text-primary-400 flex items-center gap-1.5"
									>
										<iconify-icon icon="mdi:bookmark-outline" width="15"></iconify-icon>
										{currentSection}
									</h4>
								</div>
							{/if}

							<div class="{colSpan} space-y-1.5">
								<!-- Field Label Row -->
								<div class="flex items-center justify-between">
									<div class="flex items-center gap-1.5">
										<label
											for="preview-{key}"
											class="text-sm font-semibold text-(--admin-text-muted)"
										>
											{item.label || 'Unnamed Field'}
										</label>
										{#if isRequired}
											<span class="text-error-500" title={builder_required()}>*</span>
										{/if}
										{#if (item as any).requiredIf && !item.required}
											<span
												class="rounded bg-error-500/10 px-1 py-0.5 text-[9px] font-mono text-error-500"
											>
												{preview_required_if_badge()}
											</span>
										{/if}
										{#if item.helper}
											<SystemTooltip title={item.helper}>
												<HelpIcon ariaLabel={item.helper} />
											</SystemTooltip>
										{/if}
									</div>
									<span
										class="rounded bg-surface-500/10 px-1.5 py-0.5 text-[9px] font-mono text-(--admin-text-muted) uppercase dark:text-(--admin-text-muted)"
									>
										{key}
									</span>
								</div>

								<!-- Interactive Widget Input Simulation -->
								{#if widgetKey.includes('checkbox') || widgetKey.includes('switch')}
									<label class="flex items-center gap-2 cursor-pointer pt-1">
										<input
											id="preview-{key}"
											type="checkbox"
											aria-label={item.label || key}
											bind:checked={sampleValues[key]}
											class="h-4 w-4 rounded border-surface-500/30 text-tertiary-500 focus:ring-tertiary-500"
										/>
										<span class="text-sm text-(--admin-text-muted)">
											{item.placeholder || 'Enable this option'}
										</span>
									</label>
								{:else if widgetKey.includes('media') || widgetKey.includes('image')}
									<div
										class="flex flex-col items-center justify-center rounded border-2 border-dashed border-surface-500/30 bg-surface-500/10 p-6 text-center hover:border-tertiary-500/50 transition-colors"
									>
										<iconify-icon
											icon="mdi:cloud-upload-outline"
											width="32"
											class="text-(--admin-text-muted) mb-2"
										></iconify-icon>
										<p class="text-xs font-medium text-(--admin-text-muted)">
											{preview_drag_drop_part1()}{' '}<span
												class="text-tertiary-500 dark:text-primary-500 underline"
											>
												{preview_browse()}
											</span>
										</p>
										<span class="text-[10px] text-(--admin-text-muted) mt-1">
											{preview_supports_files()}
										</span>
									</div>
								{:else if widgetKey.includes('rich') || widgetKey.includes('markdown')}
									<div
										class="rounded border border-surface-500/30 dark:border-surface-600 overflow-hidden"
									>
										<div
											class="flex items-center gap-1 border-b border-surface-500/20 bg-surface-500/10 px-2 py-1.5 text-(--admin-text-muted)"
										>
											<Button
												type="button"
												variant="transparent"
												size="sm"
												class="h-auto! min-w-0! p-1!"
												title={preview_bold()}
												aria-label={preview_bold()}
											>
												<iconify-icon icon="mdi:format-bold" width="16"></iconify-icon>
											</Button>
											<Button
												type="button"
												variant="transparent"
												size="sm"
												class="h-auto! min-w-0! p-1!"
												title={preview_italic()}
												aria-label={preview_italic()}
											>
												<iconify-icon icon="mdi:format-italic" width="16"></iconify-icon>
											</Button>
											<Button
												type="button"
												variant="transparent"
												size="sm"
												class="h-auto! min-w-0! p-1!"
												title={preview_link()}
												aria-label={preview_link()}
											>
												<iconify-icon icon="mdi:link" width="16"></iconify-icon>
											</Button>
											<Button
												type="button"
												variant="transparent"
												size="sm"
												class="h-auto! min-w-0! p-1!"
												title={preview_bullet_list()}
												aria-label={preview_bullet_list()}
											>
												<iconify-icon icon="mdi:format-list-bulleted" width="16"></iconify-icon>
											</Button>
										</div>
										<textarea
											id="preview-{key}"
											rows="4"
											aria-label={item.label || key}
											bind:value={sampleValues[key]}
											placeholder={placeholder || 'Enter formatted content...'}
											class="w-full rounded-b bg-transparent p-3 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring) dark:text-(--admin-text-body)"
										></textarea>
									</div>
								{:else if widgetKey.includes('textarea')}
									<textarea
										id="preview-{key}"
										rows="3"
										aria-label={item.label || key}
										bind:value={sampleValues[key]}
										placeholder={placeholder || 'Enter text...'}
										class="w-full rounded border border-(--admin-border-default) bg-(--admin-bg-input) px-3 py-2 text-sm text-(--admin-text-body) focus:border-tertiary-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
									></textarea>
								{:else if widgetKey.includes('date')}
									<input
										id="preview-{key}"
										type="date"
										aria-label={item.label || key}
										bind:value={sampleValues[key]}
										class="h-10 w-full rounded border border-(--admin-border-default) bg-(--admin-bg-input) px-3 text-sm text-(--admin-text-body) focus:border-tertiary-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
									/>
								{:else if widgetKey.includes('number') || widgetKey.includes('currency')}
									<input
										id="preview-{key}"
										type="number"
										aria-label={item.label || key}
										bind:value={sampleValues[key]}
										placeholder={placeholder || '0'}
										class="h-10 w-full rounded border border-(--admin-border-default) bg-(--admin-bg-input) px-3 text-sm text-(--admin-text-body) focus:border-tertiary-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
									/>
								{:else}
									<input
										id="preview-{key}"
										type="text"
										aria-label={item.label || key}
										bind:value={sampleValues[key]}
										placeholder={placeholder || `Enter ${item.label || 'value'}...`}
										class="h-10 w-full rounded border border-(--admin-border-default) bg-(--admin-bg-input) px-3 text-sm text-(--admin-text-body) focus:border-tertiary-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
									/>
								{/if}

								{#if item.helper}
									<p class="text-[11px] text-(--admin-text-muted)">
										{item.helper}
									</p>
								{/if}
							</div>
						{/if}
					{/each}
				</form>
			{/if}
		</div>
	</div>
</div>
