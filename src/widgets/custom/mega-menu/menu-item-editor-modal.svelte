<!--
@file src/widgets/custom/mega-menu/menu-item-editor-modal.svelte
@component MenuItemEditorModal - Modal editor for individual MegaMenu items

Provides a focused interface for editing the fields associated with a specific 
menu item at a specific level. Uses the standard widget loading system.

@props
- `meta: MenuEditContext` - Context containing the item, its level, and configured fields.
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import {
		common_discard,
		common_save_changes,
		usersessions_close_modal,
		widget_menu_configure_fields_hint,
		widget_menu_item_title,
		widget_menu_level_config,
		widget_menu_no_fields_configured,
		widget_menu_widget_missing,
		widget_menu_widget_missing_desc,
		widget_menu_widget_missing_field
	} from '@src/paraglide/messages';
	import { widgets } from '@src/stores/widget-store.svelte';
	import { getCachedWidgetInputLoader } from '@widgets/widget-loader-registry';
	import { modalState } from '@utils/modal.svelte';
	import { getFieldName } from '@utils/schema/field-utils';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import type { MenuEditContext } from './types';

	const loadWidgetLoader = memoizeLazyLoader(
		() => import('@src/components/collection-display/widget-loader.svelte')
	);

	let { meta }: { meta: MenuEditContext } = $props();

	/**
	 * Resolves the appropriate widget loader for a given widget name.
	 */
	function getWidgetLoader(widgetName: string) {
		return getCachedWidgetInputLoader(widgetName, widgets.widgetFunctions);
	}

	/**
	 * Persists changes and closes the modal.
	 */
	function onSave() {
		if (meta.onSave) {
			meta.onSave(meta.item._fields);
		}
		modalState.close();
	}

	/**
	 * Discards changes and closes the modal.
	 */
	function onCancel() {
		if (meta.onCancel) {
			meta.onCancel();
		}
		modalState.close();
	}
</script>

<div
	class="card p-4 w-modal shadow-xl space-y-6 max-h-[90vh] overflow-y-auto bg-surface-500/10 dark:bg-surface-900 border border-surface-500/30 dark:border-surface-500/40"
>
	<header
		class="flex items-center justify-between border-b border-surface-500/30 pb-3 dark:border-surface-500/40"
	>
		<div class="flex flex-col">
			<h2 class="text-2xl font-bold text-(--admin-text-body)">
				{widget_menu_item_title({ action: meta.isNew ? 'Add' : 'Edit' })}
			</h2>
			<span class="text-xs font-medium uppercase tracking-wider text-surface-500">
				{widget_menu_level_config({ level: meta.level + 1 })}
			</span>
		</div>
		<Button
			variant="surface"
			type="button"
			onclick={onCancel}
			aria-label={usersessions_close_modal()}
			class="p-0! min-w-0 hover:"
		>
			<iconify-icon icon="mdi:close" width="24"></iconify-icon>
		</Button>
	</header>

	<div class="space-y-6">
		{#if meta.fields && meta.fields.length > 0}
			<div class="grid grid-cols-1 gap-6">
				{#each meta.fields as field (getFieldName(field))}
					{const fieldName = $derived(getFieldName(field))}
					{const widgetName = $derived(field.widget?.Name || '')}
					{const widgetLoader = $derived(getWidgetLoader(widgetName))}

					<div class="field-wrapper">
						{#if widgetLoader}
							<svelte:boundary>
								{const { default: WidgetLoader } = await loadWidgetLoader()}
								<WidgetLoader
									loader={widgetLoader}
									{field}
									bind:value={meta.item._fields[fieldName]}
								/>
							</svelte:boundary>
						{:else}
							<div
								class="p-4 bg-error-500/10 dark:bg-error-900/20 border border-error-500/30 dark:border-error-500/40 rounded text-error-600 dark:text-error-500 flex items-center gap-3"
							>
								<iconify-icon icon="mdi:alert-circle" width="24"></iconify-icon>
								<div>
									<p class="font-semibold text-sm">{widget_menu_widget_missing()}</p>
									<p class="text-xs opacity-80">
										{widget_menu_widget_missing_desc()} <strong>{widgetName}</strong>{' '}
										{widget_menu_widget_missing_field()} <strong>{field.label}</strong>.
									</p>
								</div>
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{:else}
			<div
				class="p-12 text-center bg-surface-500/10 rounded dark:bg-surface-800/50 border-2 border-dashed border-surface-500/30 dark:border-surface-500/40"
			>
				<iconify-icon
					icon="mdi:form-select"
					width="48"
					class="mx-auto block text-surface-300 dark:text-surface-600"
				></iconify-icon>
				<p class="mt-4 text-(--admin-text-muted) font-medium">
					{widget_menu_no_fields_configured()}
				</p>
				<p class="text-xs text-surface-500 mt-1">
					{widget_menu_configure_fields_hint()}
				</p>
			</div>
		{/if}
	</div>

	<footer
		class="flex justify-end gap-3 border-t border-surface-500/30 pt-5 dark:border-surface-500/40"
	>
		<Button variant="outline" type="button" onclick={onCancel}>{common_discard()}</Button>
		<Button variant="tertiary" type="button" onclick={onSave}>
			<iconify-icon icon="mdi:check" width="20" class="me-2"></iconify-icon>
			{common_save_changes()}
		</Button>
	</footer>
</div>

<style>
	.w-modal {
		width: 100%;
		max-width: 650px;
	}

	.field-wrapper :global(.widget-container) {
		background-color: transparent;
		padding: 0;
		border-style: none;
	}
</style>
