<!--
@file src/widgets/custom/markdown/input.svelte
@component
**Split-pane Markdown Editor**
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import {
		button_edit,
		common_split,
		Fields_preview,
		widget_md_placeholder
	} from '@src/paraglide/messages';
	import { locale } from '@src/stores/locale-store.svelte';
	import { parseMarkdown } from './parse-markdown';
	import type { FieldType } from './index';

	interface Props {
		field: FieldType;
		value: any | null | undefined;
	}

	let { field, value = $bindable(null) }: Props = $props();

	const LANGUAGE = $derived(field.translated ? locale.contentLanguage : 'en');

	let rawText = $state('');
	let previewMode = $state<'split' | 'edit' | 'preview'>('split');

	$effect(() => {
		rawText = field.translated ? value?.[LANGUAGE] || '' : value || '';
	});

	function handleInput(e: Event) {
		const target = e.target as HTMLTextAreaElement;
		rawText = target.value;

		if (field.translated) {
			if (!value || typeof value !== 'object') value = {};
			value = { ...value, [LANGUAGE]: rawText };
		} else {
			value = rawText;
		}
	}
</script>

<div
	class="flex flex-col border border-surface-500 dark:border-surface-600 rounded overflow-hidden"
>
	<!-- Toolbar -->
	<div
		class="flex items-center justify-between bg-(--admin-bg-card) p-2 border-b border-surface-500/30 dark:border-surface-500/40"
	>
		<div class="flex gap-1">
			<Button
				type="button"
				size="sm"
				variant={previewMode === 'edit' ? 'tertiary' : 'surface'}
				onclick={() => (previewMode = 'edit')}
			>
				{button_edit()}
			</Button>
			<Button
				type="button"
				size="sm"
				variant={previewMode === 'split' ? 'tertiary' : 'surface'}
				onclick={() => (previewMode = 'split')}
			>
				{common_split()}
			</Button>
			<Button
				type="button"
				size="sm"
				variant={previewMode === 'preview' ? 'tertiary' : 'surface'}
				onclick={() => (previewMode = 'preview')}
			>
				{Fields_preview()}
			</Button>
		</div>
		<span class="text-[10px] text-surface-400 uppercase font-bold">{LANGUAGE}</span>
	</div>

	<!-- Editor Area -->
	<div class="flex h-100">
		{#if previewMode !== 'preview'}
			<Textarea
				aria-label={field.label || field.db_fieldName || 'Markdown editor'}
				class="flex-1 space-y-0"
				textareaClass="min-h-0 flex-1 resize-none border-0 bg-transparent p-4 font-mono text-sm shadow-none focus-visible:ring-0"
				value={rawText}
				oninput={handleInput}
				placeholder={widget_md_placeholder()}
			/>
		{/if}

		{#if previewMode !== 'edit'}
			<div
				class="flex-1 p-4 overflow-y-auto bg-white dark:bg-surface-900 prose dark:prose-invert max-w-none border-s border-surface-500/30 dark:border-surface-500/40"
			>
				<!-- eslint-disable-next-line svelte/no-at-html-tags -->
				<!-- slop:suppress security — parseMarkdown escapes every text run before emitting markup (parse-markdown.ts escapeHtml) -->
				{@html parseMarkdown(rawText)}
			</div>
		{/if}
	</div>
</div>
