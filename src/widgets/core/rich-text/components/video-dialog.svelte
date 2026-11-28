<!--
@file src/widgets/core/rich-text/components/video-dialog.svelte
@component
**VideoDialog for richText editor**

@props show - boolean
@props editor - Editor

-->

<script lang="ts">
	import FloatingInput from '@components/ui/floating-input.svelte';
	import Button from '@components/ui/button.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import {
		button_close,
		widget_rt_add_video,
		widget_rt_browse_locally,
		widget_rt_or,
		widget_rt_video_upload_unavailable,
		widget_rt_youtube
	} from '@src/paraglide/messages';
	import type { Editor } from '@tiptap/core';
	import { onMount } from 'svelte';
	import { fade } from 'svelte/transition';

	interface Props {
		editor: Editor | null;
		show?: boolean;
	}

	let { show = $bindable(false), editor }: Props = $props();

	let insertUrl = $state(false);
	let youtubeUrl = $state('');

	function close() {
		show = false;
		// Reset state after a short delay to allow the fade-out transition to complete
		setTimeout(() => {
			youtubeUrl = '';
			insertUrl = false;
		}, 200);
	}

	function handleSubmit(e: Event) {
		e.preventDefault();

		// SECURITY: Validate YouTube URL to prevent XSS
		// Only allow youtube.com and youtu.be URLs (HTTPS only)
		const youtubePattern =
			/^https:\/\/(www\.)?(youtube\.com\/watch\?v=|youtu\.be\/)([a-zA-Z0-9_-]{11})$/;

		if (youtubeUrl && editor) {
			if (youtubePattern.test(youtubeUrl)) {
				editor.chain().focus().setYoutubeVideo({ src: youtubeUrl }).run();
				close();
			} else {
				toast.error('Invalid YouTube URL. Please use a valid youtube.com or youtu.be link.');
			}
		} else {
			close();
		}
	}

	// Add 'Escape' key listener
	onMount(() => {
		const handleKeydown = (e: KeyboardEvent) => {
			if (e.key === 'Escape' && show) {
				close();
			}
		};
		window.addEventListener('keydown', handleKeydown);
		return () => {
			window.removeEventListener('keydown', handleKeydown);
		};
	});
</script>

{#if show}
	<div
		transition:fade={{ duration: 150 }}
		class="fixed inset-0 z-40 bg-black/30"
		onclick={close}
		role="presentation"
	></div>

	<div
		transition:fade={{ duration: 150 }}
		role="dialog"
		aria-modal="true"
		aria-labelledby="video-dialog-title"
		class="fixed inset-0 z-50 m-auto h-fit w-full max-w-lg rounded bg-white p-6 shadow-xl"
	>
		<Button
			variant="ghost"
			type="button"
			onclick={close}
			aria-label={button_close()}
			class="p-0! min-w-0 absolute inset-e-4 top-4"
		>
			<iconify-icon icon="material-symbols:close" width={24}></iconify-icon>
		</Button>

		<h3 id="video-dialog-title" class="mb-4 text-lg font-medium">{widget_rt_add_video()}</h3>

		{#if insertUrl}
			<form
				onsubmit={handleSubmit}
				class="relative mt-2 flex flex-col items-center justify-center gap-4"
			>
				<FloatingInput
					bind:value={youtubeUrl}
					autofocus={true}
					textColor="black"
					name="Youtube URL"
					label="Youtube URL"
				/>
				<Button type="submit" variant="primary" class="w-full">{widget_rt_add_video()}</Button>
			</form>
		{:else}
			<div class="relative mt-2 flex flex-col items-center justify-center gap-4">
				<p class="text-sm text-(--admin-text-muted)">{widget_rt_video_upload_unavailable()}</p>
				<p>{widget_rt_or()}</p>
				<div class="flex w-full justify-center gap-2">
					<Button variant="outline" class="w-full" disabled>{widget_rt_browse_locally()}</Button>
					<Button variant="secondary" class="w-full" onclick={() => (insertUrl = true)}
						>{widget_rt_youtube()}</Button
					>
				</div>
			</div>
		{/if}
	</div>
{/if}
