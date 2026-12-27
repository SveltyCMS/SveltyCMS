<!--
@file src/widgets/core/rich-text/input.svelte
@component SveltyCMS – Enterprise RichText Editor (2025 Edition)
-->

<script lang="ts">
	import { logger } from '@utils/logger';
	import { quintOut } from 'svelte/easing';
	import { slide } from 'svelte/transition';

	// Components
	// Using iconify-icon web component

	// Data

	// Components
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import { attachTokenTarget } from '@src/services/token/token-target';
	// Stores
	import { locale } from '@src/stores/locale-store.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import type { Editor } from '@tiptap/core';
	import { getLocale } from '@src/paraglide/runtime';
	import {
		button_cancel,
		widget_rt_ask_ai,
		widget_rt_ask_ai_aria,
		widget_rt_ask_ai_desc,
		widget_rt_cancel_link_aria,
		widget_rt_cancel_video_aria,
		widget_rt_color_label,
		widget_rt_command_menu,
		widget_rt_custom_color,
		widget_rt_embed,
		widget_rt_embed_video_aria,
		widget_rt_example_url,
		widget_rt_hard_break,
		widget_rt_hard_break_aria,
		widget_rt_hard_break_desc,
		widget_rt_image_alt,
		widget_rt_image_url,
		widget_rt_link_text,
		widget_rt_link_url,
		widget_rt_reset_color,
		widget_rt_reset_color_aria,
		widget_rt_set_link,
		widget_rt_set_link_aria,
		widget_rt_table_dimensions,
		widget_rt_video_url,
		widget_rt_youtube_url
	} from '@src/paraglide/messages';
	import { getTextDirection } from '@utils/string';
	import { showModal } from '@utils/modal.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import { collections } from '@src/stores/collection-store.svelte';

	// Inserting an image is the only consumer — keep the media picker out of the
	// editor bundle until the toolbar asks for it.
	const loadMediaLibraryModal = memoizeLazyLoader(
		() => import('@components/media-library-modal.svelte')
	);
	// Svelte
	import { onMount, untrack } from 'svelte';
	// Removed static createEditor import for lazy-loading

	import type { MediaFile } from '../media-upload/types';
	import { isSameHtml, normalizeRichTextValue } from './normalize-html';
	import type { FieldType } from './';
	import type { RichTextData } from './types';

	let {
		field,
		value = $bindable(),
		error
	}: {
		field: FieldType;
		value: Record<string, RichTextData> | RichTextData | null | undefined;
		error?: string | null;
	} = $props();

	const lang = $derived(field.translated ? locale.contentLanguage : 'default');

	// Editor text direction follows the content language for translated fields
	// (ar/he/fa/ur…) and the active UI locale for untranslated fields.
	const editorDir = $derived(
		lang === 'default' ? getTextDirection(getLocale()) : getTextDirection(lang)
	);

	$effect(() => {
		if (!value) {
			if (field.translated) {
				value = { [lang]: { title: '', content: '' } };
			} else {
				value = { title: '', content: '' };
			}
		} else if (!field.translated && typeof value === 'string') {
			value = normalizeRichTextValue(value);
		} else if (field.translated) {
			const current = (value as Record<string, unknown>)[lang];
			if (!current || typeof current === 'string') {
				value = {
					...(value as Record<string, RichTextData>),
					[lang]: normalizeRichTextValue(current)
				};
			}
		}
	});

	// Raw state: the TipTap Editor is a ProseMirror object graph outside Svelte's
	// reactivity. A deep `$state` proxy tracked reads inside `editor.getHTML()`,
	// so every `setContent()` write re-ran the sync effect — an endless loop
	// (`effect_update_depth_exceeded`) whenever stored HTML serialised differently
	// (images, imported WordPress markup). Toolbar re-renders ride on
	// `editorStateVersion` instead.
	let editor: Editor | null = $state.raw(null);
	let element: HTMLDivElement = $state()!;
	let createEditor: any = $state(null);
	/** True once the editor finished its initial content load (user edits only). */
	let editorReady = false;

	let editorStateVersion = $state(0);
	let showSlashMenu = $state(false);
	let showSource = $state(false); // Source View Toggle
	let activeDropdown = $state<string | null>(null);
	let activeDropdownLeft = $state(8);
	let toolbarRootEl: HTMLDivElement | undefined = $state();
	let colorInput: HTMLInputElement = $state()!;

	const activeDropdownBtn = $derived.by(() => {
		if (!activeDropdown) return null;
		for (const group of toolbarGroups) {
			for (const btn of group.buttons) {
				if (btn.type === 'dropdown' && btn.label === activeDropdown) {
					return btn;
				}
			}
		}
		return null;
	});

	// Table Picker State
	let hoverRows = $state(0);
	let hoverCols = $state(0);

	function toggleDropdown(label: string, event: MouseEvent) {
		event.stopPropagation();
		if (activeDropdown === label) {
			activeDropdown = null;
		} else {
			activeDropdown = label;
			const trigger = event.currentTarget as HTMLElement | null;
			if (trigger && toolbarRootEl) {
				const triggerRect = trigger.getBoundingClientRect();
				const rootRect = toolbarRootEl.getBoundingClientRect();
				const rawLeft = triggerRect.left - rootRect.left;
				activeDropdownLeft = Math.max(8, Math.min(rawLeft, Math.max(8, rootRect.width - 264)));
			} else {
				activeDropdownLeft = 8;
			}
		}
		// Reset popover states when switching
		if (activeDropdown !== 'Link' && activeDropdown !== 'Video') {
			linkUrl = '';
			videoUrl = '';
		}
	}

	function closeDropdowns() {
		activeDropdown = null;
		linkUrl = '';
		videoUrl = '';
	}

	function handleColorChange(e: Event) {
		const color = (e.target as HTMLInputElement).value;
		editor?.chain().focus().setColor(color).run();
	}

	// Popover States
	let linkUrl = $state('');
	let videoUrl = $state('');

	function setLink() {
		if (linkUrl) {
			editor?.chain().focus().setLink({ href: linkUrl }).run();
			closeDropdowns();
		}
	}

	function setVideo() {
		if (videoUrl) {
			editor?.chain().focus().setYoutubeVideo({ src: videoUrl }).run();
			closeDropdowns();
		}
	}

	// New Feature Functions
	async function openMediaLibrary() {
		const { default: MediaLibraryModal } = await loadMediaLibraryModal();
		showModal({
			component: MediaLibraryModal,
			props: { size: 'fullscreen' },
			response: (files: MediaFile[] | undefined) => {
				if (files && files.length > 0) {
					// Insert the first selected image
					const file = files[0];
					const storedAlt =
						(file as unknown as { alt?: string; metadata?: { alt?: string } }).alt ||
						(file as unknown as { metadata?: { alt?: string } }).metadata?.alt ||
						file.name;
					editor?.chain().focus().setImage({ src: file.url, alt: storedAlt }).run();
				}
			}
		});
	}

	async function pasteUnformatted() {
		try {
			const text = await navigator.clipboard.readText();
			editor?.chain().focus().insertContent(text).run();
		} catch (err) {
			logger.error('Failed to read clipboard:', err);
			toast.error('Could not access clipboard. Please check permissions.');
		}
	}

	// Toolbar types
	interface ToolbarButton {
		active?: () => boolean;
		cmd: () => void;
		icon: string;
		label: string;
		shortcut?: string;
		type?: 'button';
	}

	interface ToolbarDropdown {
		icon?: string;
		items?: { label: string; cmd: () => void; active: () => boolean }[];
		label: string;
		type: 'dropdown';
	}

	type ToolbarItem = ToolbarButton | ToolbarDropdown;

	interface ToolbarGroup {
		buttons: ToolbarItem[];
		condition?: () => boolean;
	}

	// Toolbar config – using official Material Design Icons (mdi)
	const toolbarGroups: ToolbarGroup[] = [
		{
			buttons: [
				{
					type: 'button',
					icon: 'arrow-u-left-top',
					label: 'Undo',
					shortcut: 'Ctrl+Z',
					cmd: () => editor?.chain().focus().undo().run(),
					active: () => false
				},
				{
					type: 'button',
					icon: 'arrow-u-right-top',
					label: 'Redo',
					shortcut: 'Ctrl+Shift+Z',
					cmd: () => editor?.chain().focus().redo().run(),
					active: () => false
				}
			]
		},
		{
			buttons: [
				{
					type: 'button',
					icon: 'format-bold',
					label: 'Bold',
					shortcut: 'Ctrl+B',
					cmd: () => editor?.chain().focus().toggleBold().run(),
					active: () => editor?.isActive('bold') ?? false
				},
				{
					type: 'button',
					icon: 'format-italic',
					label: 'Italic',
					shortcut: 'Ctrl+I',
					cmd: () => editor?.chain().focus().toggleItalic().run(),
					active: () => editor?.isActive('italic') ?? false
				},
				{
					type: 'button',
					icon: 'format-underlined',
					label: 'Underline',
					shortcut: 'Ctrl+U',
					cmd: () => editor?.chain().focus().toggleUnderline().run(),
					active: () => editor?.isActive('underline') ?? false
				},
				{
					type: 'button',
					icon: 'format-strikethrough-variant',
					label: 'Strikethrough',
					cmd: () => editor?.chain().focus().toggleStrike().run(),
					active: () => editor?.isActive('strike') ?? false
				},
				{
					type: 'button',
					icon: 'format-clear',
					label: 'Clear Formatting',
					cmd: () => editor?.chain().focus().unsetAllMarks().run(),
					active: () => false
				}
			]
		},
		{
			buttons: [
				{
					type: 'dropdown',
					label: 'Color',
					icon: 'palette',
					items: [
						{
							label: 'Default',
							cmd: () => editor?.chain().focus().unsetColor().run(),
							active: () => !editor?.getAttributes('textStyle').color
						},
						{
							label: 'Custom...',
							cmd: () => colorInput?.click(),
							active: () => editor?.isActive('textStyle', { color: /.*/ }) ?? false
						}
					]
				},
				{
					type: 'dropdown',
					label: 'Font',
					icon: 'format-font',
					items: [
						{
							label: 'Default',
							cmd: () => editor?.chain().focus().unsetFontFamily().run(),
							active: () => !editor?.getAttributes('textStyle').fontFamily
						},
						{
							label: 'Inter',
							cmd: () => editor?.chain().focus().setFontFamily('Inter').run(),
							active: () => editor?.isActive('textStyle', { fontFamily: 'Inter' }) ?? false
						},
						{
							label: 'Comic Sans',
							cmd: () => editor?.chain().focus().setFontFamily('Comic Sans MS, Comic Sans').run(),
							active: () =>
								editor?.isActive('textStyle', {
									fontFamily: 'Comic Sans MS, Comic Sans'
								}) ?? false
						},
						{
							label: 'Serif',
							cmd: () => editor?.chain().focus().setFontFamily('serif').run(),
							active: () => editor?.isActive('textStyle', { fontFamily: 'serif' }) ?? false
						},
						{
							label: 'Monospace',
							cmd: () => editor?.chain().focus().setFontFamily('monospace').run(),
							active: () => editor?.isActive('textStyle', { fontFamily: 'monospace' }) ?? false
						},
						{
							label: 'Cursive',
							cmd: () => editor?.chain().focus().setFontFamily('cursive').run(),
							active: () => editor?.isActive('textStyle', { fontFamily: 'cursive' }) ?? false
						}
					]
				},
				{
					type: 'dropdown',
					label: 'Text',
					icon: 'format-header-pound',
					items: [
						{
							label: 'Paragraph',
							cmd: () => editor?.chain().focus().setParagraph().run(),
							active: () => editor?.isActive('paragraph') ?? false
						},
						{
							label: 'Heading 1',
							cmd: () => editor?.chain().focus().toggleHeading({ level: 1 }).run(),
							active: () => editor?.isActive('heading', { level: 1 }) ?? false
						},
						{
							label: 'Heading 2',
							cmd: () => editor?.chain().focus().toggleHeading({ level: 2 }).run(),
							active: () => editor?.isActive('heading', { level: 2 }) ?? false
						},
						{
							label: 'Heading 3',
							cmd: () => editor?.chain().focus().toggleHeading({ level: 3 }).run(),
							active: () => editor?.isActive('heading', { level: 3 }) ?? false
						},
						{
							label: 'Heading 4',
							cmd: () => editor?.chain().focus().toggleHeading({ level: 4 }).run(),
							active: () => editor?.isActive('heading', { level: 4 }) ?? false
						},
						{
							label: 'Blockquote',
							cmd: () => editor?.chain().focus().toggleBlockquote().run(),
							active: () => editor?.isActive('blockquote') ?? false
						},
						{
							label: 'Code Block',
							cmd: () => editor?.chain().focus().toggleCodeBlock().run(),
							active: () => editor?.isActive('codeBlock') ?? false
						}
					]
				}
			]
		},
		{
			buttons: [
				{
					type: 'button',
					icon: 'format-list-bulleted',
					label: 'Bullet List',
					cmd: () => editor?.chain().focus().toggleBulletList().run(),
					active: () => editor?.isActive('bulletList') ?? false
				},
				{
					type: 'button',
					icon: 'format-list-numbered',
					label: 'Numbered List',
					cmd: () => editor?.chain().focus().toggleOrderedList().run(),
					active: () => editor?.isActive('orderedList') ?? false
				}
			]
		},
		{
			buttons: [
				{
					type: 'dropdown', // Changed to dropdown for popover
					icon: 'link',
					label: 'Link'
				},
				{
					type: 'button',
					icon: 'image',
					label: 'Image',
					cmd: openMediaLibrary
				},
				{
					type: 'dropdown', // Changed to dropdown for popover
					icon: 'youtube',
					label: 'Video'
				},
				{
					type: 'dropdown',
					icon: 'table',
					label: 'Table'
				},
				{
					type: 'button',
					icon: 'code-tags',
					label: 'Code Block',
					cmd: () => editor?.chain().focus().toggleCodeBlock().run(),
					active: () => editor?.isActive('codeBlock') ?? false
				}
			]
		},
		{
			buttons: [
				{
					type: 'button',
					icon: 'format-align-left',
					label: 'Align Left',
					cmd: () => editor?.chain().focus().setTextAlign('left').run(),
					active: () => editor?.isActive({ textAlign: 'left' }) ?? false
				},
				{
					type: 'button',
					icon: 'format-align-center',
					label: 'Align Center',
					cmd: () => editor?.chain().focus().setTextAlign('center').run(),
					active: () => editor?.isActive({ textAlign: 'center' }) ?? false
				},
				{
					type: 'button',
					icon: 'format-align-right',
					label: 'Align Right',
					cmd: () => editor?.chain().focus().setTextAlign('right').run(),
					active: () => editor?.isActive({ textAlign: 'right' }) ?? false
				},
				{
					type: 'button',
					icon: 'format-quote-close',
					label: 'Blockquote',
					cmd: () => editor?.chain().focus().toggleBlockquote().run(),
					active: () => editor?.isActive('blockquote') ?? false
				}
			]
		},
		{
			condition: () => !!field.aiEnabled,
			buttons: [
				{
					type: 'button',
					icon: 'sparkles',
					label: 'AI Command',
					shortcut: '/',
					cmd: () => {
						showSlashMenu = true;
					}
				}
			]
		},
		{
			buttons: [
				{
					type: 'button',
					icon: 'content-paste',
					label: 'Paste Plain Text',
					cmd: pasteUnformatted
				},
				{
					type: 'button',
					icon: 'xml',
					label: 'Source View',
					cmd: () => (showSource = !showSource),
					active: () => showSource
				}
			]
		}
	];

	// Undo/redo arrows are directional — mirror them in RTL layouts.
	function mirrorDirIcon(icon: string): string {
		return icon === 'arrow-u-left-top' || icon === 'arrow-u-right-top' ? 'rtl:-scale-x-100' : '';
	}

	onMount(() => {
		(async () => {
			const module = await import('./tiptap');
			createEditor = module.createEditor;

			const initialContent = normalizeRichTextValue(
				field.translated ? (value as Record<string, unknown>)?.[lang] : value
			).content;

			editor = createEditor(element, initialContent, lang, {
				aiEnabled: !!field.aiEnabled
			});

			if (!editor) {
				return;
			}
			editorReady = true;

			editor.on('update', () => {
				if (!editor) {
					return;
				}
				const newContent = {
					title:
						(field.translated
							? (value as Record<string, RichTextData>)?.[lang]?.title
							: (value as RichTextData)?.title) || '',
					content: editor.isEmpty ? '' : editor.getHTML()
				};

				// Cycle guard: tiptap emits 'update' for internal transactions too
				// (e.g. setContent from the sync effect). Skip the write when the
				// serialized content is unchanged, otherwise value↔editor bounce
				// runs until effect_update_depth_exceeded.
				const currentValue = field.translated
					? (value as Record<string, RichTextData>)?.[lang]
					: (value as RichTextData);
				// Trailing no-op alignment markup must not read as a content change.
				if (isSameHtml(currentValue?.content || '', newContent.content)) {
					return;
				}

				// Toolbar commands (image insert, table, bold, …) change the
				// document without firing a native input event, so the form's
				// dirty gate would keep reporting "All changes saved" and Save
				// would no-op. The initial content load never reaches here (no
				// update event, and editorReady gates the first assignment).
				if (editorReady) {
					collections.markInteracted();
				}

				if (field.translated) {
					value = {
						...(value as Record<string, RichTextData>),
						[lang]: newContent
					};
				} else {
					value = newContent;
				}
			});

			editor.on('transaction', () => {
				editorStateVersion++;
			});
		})();

		window.addEventListener('click', closeDropdowns);

		return () => {
			editor?.destroy();
			window.removeEventListener('click', closeDropdowns);
		};
	});

	$effect(() => {
		// Keep the ProseMirror direction in sync when the content/UI language
		// changes — tiptap only applies `dir` at creation, so switching from an
		// LTR to an RTL content language used to keep the old direction.
		if (editor?.view?.dom) {
			editor.view.dom.setAttribute('dir', editorDir);
		}
		if (element) {
			element.setAttribute('dir', editorDir);
		}
	});

	$effect(() => {
		let content = '';
		if (field.translated) {
			content = (value as Record<string, RichTextData>)?.[lang]?.content || '';
		} else {
			content = (value as RichTextData)?.content || '';
		}
		// Tracked read: re-runs when the editor instance is assigned on mount.
		const activeEditor = editor;
		if (!activeEditor) return;
		// Editor state and serialisation are untracked: `setContent()` dispatches a
		// ProseMirror transaction, and tracking its reads/writes from this effect
		// re-scheduled it forever for image / imported HTML that TipTap re-serialises
		// differently (`effect_update_depth_exceeded`).
		untrack(() => {
			if (!isSameHtml(activeEditor.getHTML(), content)) {
				activeEditor.commands.setContent(content, { emitUpdate: false });
			}
		});
	});
</script>

<div
	class="my-2 relative bg-white dark:bg-surface-900 dark:text-surface-50 {error
		? 'border-error-500 bg-error-500-10'
		: ''}"
	style="border-radius: var(--admin-radius-input, 0.25rem); border: var(--admin-border-width, 1px) solid {error
		? 'var(--color-error-500)'
		: 'var(--admin-border-default, var(--color-surface-200))'}"
>
	<!-- Toolbar -->
	<div
		bind:this={toolbarRootEl}
		class="relative border-b border-surface-500/30 bg-surface-500/10 dark:border-surface-500/40 dark:bg-surface-800/40"
	>
		<div class="flex w-full flex-nowrap items-center gap-1 overflow-x-auto px-2 py-1.5">
			{#each toolbarGroups as group, groupIdx (groupIdx)}
				{#if !group.condition || group.condition()}
					{#if groupIdx > 0}
						<div
							class="mx-0.5 h-5 w-px shrink-0 bg-surface-500/30 dark:bg-surface-500/40"
							aria-hidden="true"
						></div>
					{/if}
					<div class="flex shrink-0 items-center gap-0.5">
						{#each group.buttons as btn (btn.label)}
							{#if btn.type === 'dropdown'}
								<div class="relative">
									<SystemTooltip title={btn.label}>
										<Button
											variant="transparent"
											type="button"
											size="sm"
											onclick={(e: MouseEvent) => toggleDropdown(btn.label, e)}
											aria-label={btn.label}
											aria-expanded={activeDropdown === btn.label}
											class="h-8 min-w-0 px-1.5! text-surface-600 hover:bg-surface-500/10 hover:brightness-100 dark:text-surface-400 {editorStateVersion &&
											activeDropdown === btn.label
												? 'bg-tertiary-500/10 text-tertiary-500 dark:bg-primary-500/20 dark:text-primary-400'
												: ''}"
										>
											{#if btn.icon}
												<iconify-icon
													icon="mdi:{btn.icon}"
													width="18"
													class={mirrorDirIcon(btn.icon)}
												></iconify-icon>
											{/if}
											<iconify-icon
												icon="mdi:chevron-down"
												width="12"
												aria-hidden="true"
											></iconify-icon>
										</Button>
									</SystemTooltip>
								</div>
							{:else}
								<SystemTooltip title={btn.label}>
									<Button
										variant="transparent"
										type="button"
										size="sm"
										aria-label={btn.label}
										aria-pressed={btn.active?.() ?? false}
										onclick={btn.cmd}
										class="size-8 min-w-0 p-0! text-surface-600 hover:bg-surface-500/10 hover:brightness-100 dark:text-surface-400 {editorStateVersion &&
										btn.active?.()
											? 'bg-tertiary-500/10 text-tertiary-500 dark:bg-primary-500/20 dark:text-primary-400'
											: ''}"
									>
										<iconify-icon
											icon="mdi:{btn.icon}"
											width="18"
											class={mirrorDirIcon(btn.icon)}
										></iconify-icon>
									</Button>
								</SystemTooltip>
							{/if}
						{/each}
					</div>
				{/if}
			{/each}
		</div>

		{#if activeDropdownBtn}
			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div
				class="absolute top-full z-60 mt-1 min-w-45 max-w-[calc(100vw-2rem)] rounded border border-surface-500/30 bg-white p-1 shadow-xl ring-1 ring-black/5 dark:border-surface-500/40 dark:bg-surface-800 dark:text-white"
				style="inset-inline-start: {activeDropdownLeft}px;"
				onclick={(e: MouseEvent) => e.stopPropagation()}
			>
				{#if activeDropdownBtn.label === 'Table'}
					<div class="p-2 w-48">
						<div class="mb-2 text-xs font-medium text-(--admin-text-muted) text-center">
							{hoverRows || 1}
							x {hoverCols || 1}
						</div>
						<div
							class="grid grid-cols-5 gap-1"
							onmouseleave={() => {
								hoverRows = 0;
								hoverCols = 0;
							}}
							role="grid"
							tabindex="0"
						>
							{#each new Array(5) as _, r (r)}
								{#each new Array(5) as _, c (c)}
									<button
										class="w-8 h-8 rounded-sm border transition-colors {r < hoverRows &&
										c < hoverCols
											? 'bg-tertiary-500/10 border-tertiary-500 dark:bg-tertiary-600 dark:border-tertiary-400'
											: 'bg-surface-500/10 border-surface-500/30 dark:bg-surface-700 dark:border-surface-600'}"
										aria-label={widget_rt_table_dimensions({
											rows: r + 1,
											cols: c + 1
										})}
										onmouseover={() => {
											hoverRows = r + 1;
											hoverCols = c + 1;
										}}
										onfocus={() => {
											hoverRows = r + 1;
											hoverCols = c + 1;
										}}
										onclick={(e) => {
											e.stopPropagation();
											editor
												?.chain()
												.focus()
												.insertTable({
													rows: r + 1,
													cols: c + 1,
													withHeaderRow: true
												})
												.run();
											closeDropdowns();
										}}
									></button>
								{/each}
							{/each}
						</div>
					</div>
				{:else if activeDropdownBtn.label === 'Color'}
					<div class="p-2 w-48">
						<button
							class="mb-2 flex w-full items-center gap-2 rounded px-2 py-1.5 text-start text-sm hover:bg-surface-500/10 dark:hover:bg-surface-700/50 transition text-surface-600 dark:text-white"
							onclick={() => {
								editor?.chain().focus().unsetColor().run();
								closeDropdowns();
							}}
							aria-label={widget_rt_reset_color_aria()}
						>
							<iconify-icon icon="mdi:format-color-clear" width="18"></iconify-icon>
							{widget_rt_reset_color()}
						</button>

						<div class="mb-2 grid grid-cols-5 gap-1">
							{#each
								[
									'#000000',
									'#4b5563',
									'#9ca3af',
									'#ffffff',
									'#ef4444',
									'#f97316',
									'#eab308',
									'#22c55e',
									'#3b82f6',
									'#a855f7'
								] as color (color)
							}
								<button
									class="w-8 h-8 rounded-full border border-surface-500/30 dark:border-surface-600 transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2"
									style="background-color: {color};"
									onclick={(e) => {
										e.stopPropagation();
										editor?.chain().focus().setColor(color).run();
										closeDropdowns();
									}}
									aria-label={widget_rt_color_label({ color })}
									title={color}
								></button>
							{/each}
						</div>

						<div class="relative pt-2 border-t border-surface-500/30 dark:border-surface-500/40">
							<div class="relative w-full h-8 group overflow-hidden rounded">
								<div
									class="absolute inset-0 flex items-center justify-center bg-linear-to-r from-error-500 via-success-500 to-tertiary-500 opacity-90 group-hover:opacity-100 transition-opacity"
								>
									<iconify-icon
										icon="mdi:palette"
										class="text-white drop-shadow-md"
										width="18"
									></iconify-icon>
								</div>
								<input
									aria-label={widget_rt_link_url()}
									type="color"
									class="absolute inset-0 w-full h-full opacity-0"
									onchange={handleColorChange}
									onclick={(e) => e.stopPropagation()}
									title={widget_rt_custom_color()}
								/>
							</div>
						</div>
					</div>
				{:else if activeDropdownBtn.label === 'Link'}
					<div class="p-2 w-64">
						<div class="flex flex-col gap-2">
							<Input
								type="url"
								aria-label={widget_rt_link_url()}
								bind:value={linkUrl}
								placeholder={widget_rt_example_url()}
								class="w-full space-y-0"
								inputClass="h-8 w-full text-sm"
								onkeydown={(e) => e.key === 'Enter' && setLink()}
							/>
							<div class="flex justify-end gap-2">
								<Button
									variant="secondary"
									size="sm"
									onclick={closeDropdowns}
									aria-label={widget_rt_cancel_link_aria()}
								>
									{button_cancel()}
								</Button>
								<Button
									variant="primary"
									size="sm"
									onclick={setLink}
									aria-label={widget_rt_set_link_aria()}
								>
									{widget_rt_set_link()}
								</Button>
							</div>
						</div>
					</div>
				{:else if activeDropdownBtn.label === 'Video'}
					<div class="p-2 w-64">
						<div class="flex flex-col gap-2">
							<Input
								type="url"
								aria-label={widget_rt_video_url()}
								bind:value={videoUrl}
								placeholder={widget_rt_youtube_url()}
								class="w-full space-y-0"
								inputClass="h-8 w-full text-sm"
								onkeydown={(e) => e.key === 'Enter' && setVideo()}
							/>
							<div class="flex justify-end gap-2">
								<Button
									variant="secondary"
									size="sm"
									onclick={closeDropdowns}
									aria-label={widget_rt_cancel_video_aria()}
								>
									{button_cancel()}
								</Button>
								<Button
									variant="primary"
									size="sm"
									onclick={setVideo}
									aria-label={widget_rt_embed_video_aria()}
								>
									{widget_rt_embed()}
								</Button>
							</div>
						</div>
					</div>
				{:else if activeDropdownBtn.items}
					{#each activeDropdownBtn.items as item (item.label)}
						<button
							class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-start text-sm hover:bg-surface-500/10 dark:hover:bg-surface-700/50 transition {item.active()
								? 'text-tertiary-500 dark:text-primary-500 bg-primary-500/10 dark:bg-primary-900/20'
								: 'text-surface-600 dark:text-white'}"
							aria-label={item.label}
							onclick={(e) => {
								e.stopPropagation();
								item.cmd();
								closeDropdowns();
							}}
						>
							{item.label}
						</button>
					{/each}
				{/if}
			</div>
		{/if}
	</div>

	<!-- Editor -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		bind:this={element}
		dir={editorDir}
		onclick={() => editor?.chain().focus().run()}
		class="prose dark:prose-invert max-w-none px-3 py-2 min-h-40 focus:outline-none leading-relaxed cursor-text {showSource
			? 'hidden'
			: ''}"
	>
		<!-- Tiptap content -->
	</div>

	<!-- Token Picker Proxy Input -->
	<!--
		This hidden input receives the focus when the external "Insert Token" button is clicked.
		It triggers the attachTokenTarget attachment to open the picker.
		The onInsert handler then redirects the inserted token to the actual Tiptap editor.
		This prevents the Token Picker from opening whenever the user just clicks into the editor to type.
	-->
	<input
		aria-label={widget_rt_image_url()}
		type="text"
		id={field.db_fieldName}
		class="sr-only"
		aria-hidden="true"
		tabindex="-1"
		{@attach attachTokenTarget(() => ({
			name: field.db_fieldName,
			label: field.label,
			collection: (field as any).collection,
			onInsert: (token: string) => {
				// Insert token into the Tiptap editor at current cursor position
				editor?.chain().focus().insertContent(token).run();
			}
		}))}
	/>

	{#if showSource}
		<textarea
			aria-label={widget_rt_image_alt()}
			class="w-full min-h-48 p-3 font-mono text-sm bg-surface-500/10 dark:bg-surface-900 text-surface-900 dark:text-surface-400 border-none resize-y outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
			value={editor?.getHTML() || ''}
			oninput={(e) => {
				const content = (e.target as HTMLTextAreaElement).value;
				editor?.commands.setContent(content, { emitUpdate: true });
			}}
		></textarea>
	{/if}

	<!-- Error -->
	{#if error}
		<div
			class="border-t border-error-500/30 bg-error-500/10 dark:border-error-500/40 dark:bg-error-900/20 px-8 py-4 text-sm text-error-600 dark:text-error-400"
		>
			{error}
		</div>
	{/if}

	<!-- Slash Menu Modal -->
	{#if showSlashMenu}
		<div
			transition:slide={{ duration: 200, easing: quintOut }}
			role="button"
			tabindex="0"
			class="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm"
			onclick={(e) => {
				if (e.target === e.currentTarget) showSlashMenu = false;
			}}
			onkeydown={(e) => {
				if (e.key === 'Escape') {
					showSlashMenu = false;
				}
				if (e.key === 'Enter' || e.key === ' ') {
					if (e.target === e.currentTarget) {
						e.preventDefault();
						showSlashMenu = false;
					}
				}
			}}
		>
			<div
				class="w-full max-w-lg rounded border border-surface-500/30 dark:text-surface-50 bg-white dark:bg-surface-900 p-6 shadow-2xl"
			>
				<h3 class="mb-5 text-xl font-semibold text-surface-900 dark:text-white">
					{widget_rt_command_menu()}
				</h3>
				<div class="space-y-2">
					<button
						class="flex w-full items-center gap-4 rounded px-5 py-4 hover:bg-surface-500/10 dark:hover:bg-surface-700 transition"
						onclick={() => {
							editor?.chain().focus().setHardBreak().run();
							showSlashMenu = false;
						}}
						aria-label={widget_rt_hard_break_aria()}
					>
						<iconify-icon icon="mdi:arrow-down-bold" width="22"></iconify-icon>
						<div class="text-start">
							<div class="font-medium text-surface-900 dark:text-white">
								{widget_rt_hard_break()}
							</div>
							<div class="text-sm text-surface-500 dark:text-surface-50">
								{widget_rt_hard_break_desc()}
							</div>
						</div>
					</button>
					{#if field.aiEnabled}
						<button
							class="flex w-full items-center gap-4 rounded px-5 py-4 hover:bg-surface-500/10 dark:hover:bg-surface-700 transition"
							onclick={() => {
								editor?.chain().focus().insertContent('/ai ');
								showSlashMenu = false;
							}}
							aria-label={widget_rt_ask_ai_aria()}
						>
							<iconify-icon icon="mdi:sparkles" width="22"></iconify-icon>
							<div class="text-start">
								<div class="font-medium text-surface-900 dark:text-white">{widget_rt_ask_ai()}</div>
								<div class="text-sm text-surface-500 dark:text-surface-50">
									{widget_rt_ask_ai_desc()}
								</div>
							</div>
						</button>
					{/if}
				</div>
			</div>
		</div>
	{/if}

	<input
		aria-label={widget_rt_link_text()}
		bind:this={colorInput}
		type="color"
		class="hidden"
		onchange={handleColorChange}
	/>
</div>

<!-- copy:ignore -->
<style>
	:global(.ProseMirror) {
		height: 100%;
		min-height: inherit;
		text-align: start;
	}
	/* Ensure the editor fills the container and is clickable everywhere */
	:global(.ProseMirror > *:first-child) {
		margin-top: 0;
	}
	:global(.ProseMirror > *:last-child) {
		margin-bottom: 0;
	}
	/* Inserted images render at natural width (responsive), matching the public
	   page, instead of a fixed 200px box. Resized images keep their inline width. */
	:global(.ProseMirror img) {
		max-width: 100%;
		height: auto;
	}
	/* Dark mode cursor visibility */
	:global(.dark .ProseMirror) {
		color: #f9fafb; /* gray-50 - high contrast white text */
		caret-color: #60a5fa; /* gray-50 - high contrast white text */
	}
	:global(.dark .ProseMirror p),
	:global(.dark .ProseMirror h1),
	:global(.dark .ProseMirror h2),
	:global(.dark .ProseMirror h3),
	:global(.dark .ProseMirror li) {
		color: #f9fafb; /* gray-50 */
	}
	:global(.ProseMirror-focused) {
		caret-color: #2563eb; /* blue-600 */
	}
	:global(.dark .ProseMirror-focused) {
		caret-color: #60a5fa; /* blue-400 */
	}
	:global(.ProseMirror p.is-editor-empty:first-child::before) {
		float: left;
		height: 0;
		color: #adb5bd;
		pointer-events: none;
		content: attr(data-placeholder);
	}
	:global(.dark .ProseMirror p.is-editor-empty:first-child::before) {
		color: #6b7280; /* gray-500 for better dark mode visibility */
	}
	:global(.ProseMirror table) {
		width: 100%;
		margin: 0;
		overflow: hidden;
		table-layout: fixed;
		border-collapse: collapse;
	}
	:global(.ProseMirror td),
	:global(.ProseMirror th) {
		position: relative;
		box-sizing: border-box;
		min-width: 1em;
		padding: 6px 8px;
		vertical-align: top;
		border: 1px solid #ced4da;
	}
	:global(.ProseMirror th) {
		font-weight: bold;
		text-align: left;
		background-color: #f1f3f5;
	}
	/* Dark mode table styles */
	:global(.dark .ProseMirror td),
	:global(.dark .ProseMirror th) {
		border-color: #3f3f46; /* surface-700 */
	}
	:global(.dark .ProseMirror th) {
		background-color: #27272a; /* surface-800 */
	}
</style>
