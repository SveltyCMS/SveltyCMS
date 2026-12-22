<!--
@file src/widgets/core/media-upload/input.svelte
@component
**Media Upload Widget Component**

@example
<Input field={{ label: "Upload Image", db_fieldName: "image", translated: true, required: true }}  aria-label="Input" />

### Props
- `field: FieldType` - Configuration object for the media upload field
- `value: string | string[] | null | undefined` - Current value(s) representing media IDs
- `error?: string | null` - Optional error message to display

### Features
- **Single and Multiple Uploads**: Supports both single and multi-file uploads based on the `multiupload` property in the `field` prop.
- **Drag-and-Drop Reordering**: Utilizes `svelte-dnd-action` for drag-and-drop reordering of selected media files.
- **Media Library Integration**: Opens a modal media library for selecting files, with a callback to handle selected files.
- **Dynamic Fetching**: Automatically fetches media data when IDs change.
-->

<script lang="ts">
	import { memoizeLazyLoader } from '@utils/lazy-module';
	const loadMediaLibraryModal = memoizeLazyLoader(
		() => import('@components/media-library-modal.svelte')
	);
	const loadAspectPreviewModal = memoizeLazyLoader(
		() => import('@components/media/aspect-preview-modal.svelte')
	);
	import {
		builder_remove,
		common_drag_reorder,
		common_media_files,
		widget_aspect_ratio_preview
	} from '@src/paraglide/messages';
	import { collections, setCollectionValue } from '@src/stores/collection-store.svelte';
	import { logger } from '@utils/logger';
	import { getFieldName } from '@utils/schema/field-utils';
	import type { MediaBase, MediaImage } from '@utils/media/media-models';
	import { getMimeType, isAllowedUploadMime, mediaDisplayUrl } from '@utils/media/media-utils';
	import { MEDIA_MAX_UPLOAD_BYTES } from '@utils/media/media-upload-limits';
	import Portal from '@components/ui/portal.svelte';
	import Badge from '@components/ui/badge.svelte';
	import { flip } from 'svelte/animate';
	import { untrack } from 'svelte';
	import { attachLiftAndCarry } from '@utils/media/media-lift-drag';
	import { attachDroppable } from '@thisux/sveltednd';
	import type { DragDropState } from '@thisux/sveltednd';
	import { page } from '$app/state';
	import type { FieldType } from './';
	import type { MediaFile } from './types';
	import { loadMediaDocs, mediaCache } from './media-cache';
	import {
		IMAGE_EDITOR_MODAL_CLASSES,
		IMAGE_EDITOR_MODAL_SIZE
	} from '@src/components/image-editor/image-editor-modal.ts';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { modalState } from '@utils/modal.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import 'iconify-icon';

	const tenantId = $derived(page.data?.tenantId);

	const MAX_FILE_SIZE = MEDIA_MAX_UPLOAD_BYTES;

	function validateFile(file: { name: string; type: string; size: number }): {
		valid: boolean;
		error?: string;
	} {
		const mime = file.type || getMimeType(file.name) || '';
		if (!isAllowedUploadMime(mime)) {
			return { valid: false, error: `Invalid file type: ${file.type || 'unknown'}` };
		}

		if (file.size > MAX_FILE_SIZE) {
			return {
				valid: false,
				error: `File too large (max ${(MAX_FILE_SIZE / 1024 / 1024).toFixed(0)}MB): ${(file.size / 1024 / 1024).toFixed(2)}MB`
			};
		}

		return { valid: true };
	}

	let {
		field,
		value = $bindable(),
		error,
		collectionName
	}: {
		field: FieldType;
		value: string | string[] | null | undefined;
		error?: string | null;
		collectionName?: string;
	} = $props();

	let selectedFiles = $state<MediaFile[]>([]);
	let showMediaLibrary = $state(false);
	let aspectPreviewFile = $state<MediaFile | null>(null);
	const focalPointPluginEnabled = $derived(page.data?.pluginStates?.['focal-point'] === true);
	const fieldKey = $derived(getFieldName(field, false));

	function syncCollectionValue(nextValue: string | string[] | null) {
		value = nextValue;

		if (!fieldKey) {
			return;
		}

		const current = (collections.activeValue as Record<string, unknown> | undefined) ?? {};
		if (current[fieldKey] !== nextValue) {
			setCollectionValue({
				...current,
				[fieldKey]: nextValue
			});
		}
	}

	/** Normalize path to ensure consistent `/files/` prefix without duplicates. */
	function normalizePath(p: string | undefined | null): string {
		if (!p) return '';
		if (p.startsWith('/files/')) return p;
		if (p.startsWith('http://') || p.startsWith('https://')) return p;
		return `/files/${p
			.replace(/^mediaFolder\//, '')
			.replace(/^files\//, '')
			.replace(/^\/+/, '')}`;
	}

	/**
	 * Map an API media document to the widget DTO.
	 *
	 * `/api/media/:id` answers with `{ success, data }`; reading fields off the
	 * envelope (the old behaviour) produced `undefined` for every field and a
	 * broken preview on reload.
	 */
	function toMediaFile(found: Record<string, unknown>, fallbackId: string): MediaFile {
		const original = normalizePath(
			typeof found.url === 'string' ? found.url : (found.path as string | undefined)
		);
		return {
			_id: String(found._id ?? fallbackId),
			name: String(found.filename ?? found.name ?? ''),
			type: String(found.mimeType ?? found.type ?? ''),
			size: typeof found.size === 'number' ? found.size : 0,
			url: original,
			thumbnailUrl: mediaDisplayUrl(found as { url?: string | null }, 'sm') || original,
			metadata: (found.metadata as Record<string, unknown> | undefined) ?? undefined,
			aiTags: Array.isArray((found.metadata as Record<string, unknown> | undefined)?.aiTags)
				? ((found.metadata as Record<string, unknown>).aiTags as string[])
				: []
		} as MediaFile;
	}

	async function fetchMediaData(ids: string[]): Promise<MediaFile[]> {
		logger.debug('Fetching data for IDs:', ids);
		try {
			// One coalesced request for every id this render pass needs (the cache
			// short-circuits already-hydrated assets). A per-id loop here meant one
			// `/api/media/:id` request per selected asset.
			const missing = ids.filter((id) => !mediaCache.get(id));
			const docs = missing.length > 0 ? await loadMediaDocs(missing) : new Map();

			const fetchedFiles: MediaFile[] = [];
			for (const id of ids) {
				const cached = mediaCache.get(id);
				if (cached) {
					fetchedFiles.push(cached);
					continue;
				}

				const found = docs.get(id) as Record<string, unknown> | undefined;
				if (!found) continue;

				const file = toMediaFile(found, id);
				mediaCache.set(id, file);
				fetchedFiles.push(file);
			}
			return fetchedFiles;
		} catch (e) {
			logger.error('Error fetching media data:', e);
			return [];
		}
	}

	function getFileIcon(file: MediaFile): string {
		const fileName = file.name || '';
		const fileExt = fileName.substring(fileName.lastIndexOf('.')).toLowerCase();

		switch (true) {
			case file.type?.startsWith('image/'):
				return 'fa-solid:image';
			case file.type?.startsWith('video/'):
				return 'fa-solid:video';
			case file.type?.startsWith('audio/'):
				return 'fa-solid:play-circle';
			case fileExt === '.pdf':
				return 'vscode-icons:file-type-pdf2';
			case fileExt === '.doc' || fileExt === '.docx' || fileExt === '.docm':
				return 'vscode-icons:file-type-word';
			case fileExt === '.ppt' || fileExt === '.pptx':
				return 'vscode-icons:file-type-powerpoint';
			case fileExt === '.xls' || fileExt === '.xlsx':
				return 'vscode-icons:file-type-excel';
			case fileExt === '.txt':
				return 'fa-solid:file-lines';
			case fileExt === '.zip' || fileExt === '.rar':
				return 'fa-solid:file-zipper';
		}
		return 'vscode-icons:file';
	}

	$effect(() => {
		const rawValues = Array.isArray(value) ? value : value ? [value] : [];
		const ids = rawValues
			.map((entry) =>
				typeof entry === 'string'
					? entry
					: entry && typeof entry === 'object'
						? String((entry as { _id?: unknown })._id ?? '')
						: ''
			)
			.filter(Boolean);
		if (ids.length > 0) {
			// Check if we need to fetch - either missing IDs or selectedFiles is empty
			const missingIds = ids.filter((id) => !selectedFiles.some((f) => f._id === id));
			if (missingIds.length > 0 || selectedFiles.length === 0) {
				fetchMediaData(ids).then((files) => {
					// Merge with existing files, avoiding duplicates
					const existingIds = new Set(selectedFiles.map((f) => f._id));
					const newFiles = files.filter((f) => !existingIds.has(f._id));
					if (newFiles.length > 0) {
						selectedFiles = [...selectedFiles, ...newFiles];
					}
				});
			}
		}
	});

	$effect(() => {
		const newIds = selectedFiles.map((file) => file._id).filter(Boolean);
		const currentIds = Array.isArray(value) ? value : value ? [value] : [];

		// Idempotence guard: `syncCollectionValue` writes the reactive store, which
		// feeds `value` back into this effect. Without the equality check the
		// create form hits `effect_update_depth_exceeded`.
		const sameValue = field.multiupload
			? currentIds.length === newIds.length && currentIds.every((id, index) => id === newIds[index])
			: (currentIds[0] ?? null) === (newIds[0] ?? null);
		if (sameValue) return;

		if (field.multiupload) {
			syncCollectionValue(newIds);
		} else {
			syncCollectionValue(newIds[0] || null);
		}
	});

	function openMediaLibrary() {
		showMediaLibrary = true;
	}

	function closeMediaLibrary() {
		showMediaLibrary = false;
	}

	function handleMediaSelection(files: (MediaBase | MediaImage)[]) {
		if (!(files && Array.isArray(files))) {
			return;
		}

		const mappedFiles: MediaFile[] = files.map((f) => ({
			_id: f._id as string,
			name: (f as any).filename,
			type: (f as any).mimeType,
			size: (f as any).size,
			url: (f as any).url,
			thumbnailUrl: (f as any).thumbnails?.md?.url || (f as any).url
		}));

		const validFiles = mappedFiles.filter((file) => {
			const validation = validateFile(file);
			if (!validation.valid) {
				logger.warn(`Rejected file ${file.name}: ${validation.error}`);
				return false;
			}
			return true;
		});

		if (field.multiupload) {
			selectedFiles = [...selectedFiles, ...validFiles];
		} else if (validFiles.length > 0) {
			selectedFiles = [validFiles[0]];
		}

		showMediaLibrary = false;
	}

	/** Open the image editor for a stored asset and write the result back in place. */
	async function handleEditImage(file: MediaFile) {
		if (!file._id) return;
		const { default: ImageEditorModal } =
			await import('@src/components/image-editor/image-editor-modal.svelte');
		modalState.trigger(ImageEditorModal as any, {
			image: {
				_id: file._id,
				url: file.url || file.thumbnailUrl,
				filename: file.name,
				mimeType: file.type,
				metadata: file.metadata,
				thumbnails: { sm: { url: file.thumbnailUrl } }
			},
			onsave: handleEditorSave,
			size: IMAGE_EDITOR_MODAL_SIZE,
			modalClasses: IMAGE_EDITOR_MODAL_CLASSES
		});
	}

	async function handleEditorSave(detail: {
		mediaId?: string;
		manipulations?: Record<string, unknown>;
	}) {
		const mediaId = detail.mediaId;
		if (!mediaId || !detail.manipulations) return;

		try {
			// Editing an existing asset is a versioned, in-place update: force
			// `overwrite` so the bake preserves metadata and records the previous
			// file under `metadata.versions` instead of creating a second gallery
			// tile (the editor's default `saveBehavior: "new"` duplicated assets
			// and dropped alt/caption/tags).
			const response = await fetch(`/api/media/manipulate/${encodeURIComponent(mediaId)}`, {
				method: 'POST',
				headers: clientJsonHeaders(page.data.csrfToken),
				body: JSON.stringify({
					manipulations: { ...detail.manipulations, saveBehavior: 'overwrite' }
				})
			});
			const payload = (await response.json().catch(() => null)) as {
				success?: boolean;
				data?: Record<string, unknown>;
				message?: string;
			} | null;

			if (!response.ok || !payload?.success || !payload.data) {
				toast.error(payload?.message || 'Could not save the edited image');
				return;
			}

			// The hash (and therefore the URL) changes on save — replace the cached
			// DTO so the field preview cannot keep serving the old renditions.
			const updated = toMediaFile(payload.data, mediaId);
			mediaCache.set(mediaId, updated);
			selectedFiles = selectedFiles.map((file) => (file._id === mediaId ? updated : file));
			toast.success('Image updated');
		} catch (err) {
			logger.error('Failed to save the edited image from the media widget', err);
			toast.error('Could not save the edited image');
		}
	}

	function removeFile(fileId: string) {
		selectedFiles = selectedFiles.filter((file) => file._id !== fileId);
	}

	function handleMediaDrop(state: DragDropState<MediaFile>) {
		const dragged = state.draggedItem;
		if (!dragged) return;
		const fromIndex = selectedFiles.findIndex(
			(f) => f._id === dragged._id || (Boolean(dragged.hash) && f.hash === dragged.hash)
		);
		if (fromIndex < 0) return;

		const targetEl = state.targetElement?.closest('[data-file-id]') as HTMLElement | null;
		const targetFileId = targetEl?.dataset?.fileId;

		if (
			targetFileId &&
			(targetFileId === dragged._id || targetFileId === selectedFiles[fromIndex]._id)
		) {
			return;
		}

		let targetIndex: number;
		if (targetFileId) {
			targetIndex = selectedFiles.findIndex((f) => f._id === targetFileId);
			if (targetIndex >= 0 && state.dropPosition === 'after') targetIndex++;
		} else {
			targetIndex = selectedFiles.length;
		}
		if (targetIndex < 0) targetIndex = selectedFiles.length;
		targetIndex = Math.max(0, Math.min(targetIndex, selectedFiles.length));

		if (fromIndex === targetIndex) return;
		selectedFiles = untrack(() => {
			const newFiles = [...selectedFiles];
			const [movedItem] = newFiles.splice(fromIndex, 1);
			const adjusted = fromIndex < targetIndex ? targetIndex - 1 : targetIndex;
			newFiles.splice(adjusted, 0, movedItem);
			return newFiles;
		});
	}
</script>

<div
	class={[
		'min-h-30 rounded border-2 border-dashed border-surface-500/30 p-4 dark:border-surface-600',
		error && '!border-error-500'
	]}
>
	{#if selectedFiles.length > 0}
		<div
			class="mb-4 grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-4"
			{@attach attachDroppable<MediaFile>(() => ({
				container: 'media-grid',
				callbacks: { onDrop: handleMediaDrop },
				direction: 'grid' as const,
				attributes: { dragOverClass: 'bg-secondary-200' }
			}))}
			role="list"
			aria-label={common_media_files()}
		>
			{#each selectedFiles as file (file._id)}
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<div
					class="relative overflow-hidden border border-surface-500/30 dark:text-surface-50"
					style="border-radius: var(--admin-radius-input, 0.25rem); touch-action: pan-y;"
					data-file-id={file._id}
					animate:flip
					{@attach attachLiftAndCarry(() => ({
						container: 'media-grid',
						dragData: file,
						handle: '.media-drag-handle',
						keyboard: true
					}))}
					role="listitem"
					tabindex="0"
				>
					<button
						type="button"
						class="media-drag-handle absolute inset-s-1 top-1 z-10 flex min-h-8 min-w-8 max-sm:min-h-10 max-sm:min-w-10 touch-none items-center justify-center rounded-full border-none bg-surface-900/50 text-white transition-colors hover:bg-surface-900/75 cursor-grab active:cursor-grabbing focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
						aria-label={`Drag to reorder ${file.name}`}
						title={common_drag_reorder()}
					>
						<iconify-icon icon="mdi:drag" width="14"></iconify-icon>
					</button>
					<button
						type="button"
						class="block w-full text-start"
						onclick={openMediaLibrary}
						aria-label={`Change media for ${file.name}`}
					>
						{#if file.type?.startsWith('image/') || (file.thumbnailUrl && !file.thumbnailUrl.endsWith('.pdf'))}
							<div class="media-widget-checkerboard flex h-30 w-full items-center justify-center">
								<img
									src={file.thumbnailUrl}
									alt={file.name}
									title={file.name}
									class="h-full w-full object-contain"
									loading="lazy"
									decoding="async"
									data-testid="media-widget-preview"
								/>
							</div>
						{:else}
							<div class="flex h-30 w-full items-center justify-center bg-(--admin-bg-card)">
								<iconify-icon icon={getFileIcon(file)} width="48"></iconify-icon>
							</div>
						{/if}
					</button>
					<div class="p-1">
						<span class="block truncate text-center text-xs font-bold" title={file.name}>
							{file.name}
						</span>
						{#if (file as any).aiTags?.length}
							<div class="mt-1 flex flex-wrap justify-center gap-0.5">
								{#each (file as any).aiTags.slice(0, 3) as tag, i (tag + i)}
									<Badge variant="secondary" size="sm" class="text-[8px]">{tag}</Badge>
								{/each}
								{#if (file as any).aiTags.length > 3}
									<span class="text-[8px] opacity-50">...</span>
								{/if}
							</div>
						{/if}
					</div>
					{#if focalPointPluginEnabled && file.type?.startsWith('image/')}
						<button
							type="button"
							onclick={(e) => {
								e.stopPropagation();
								aspectPreviewFile = file;
							}}
							class="absolute inset-e-1 top-8 flex h-6 w-6 items-center justify-center rounded-full border-none bg-surface-900/50 text-white transition-colors hover:bg-surface-900/75"
							aria-label={`Preview aspect ratios for ${file.name}`}
							title={widget_aspect_ratio_preview()}
						>
							<iconify-icon icon="mdi:aspect-ratio" width="13"></iconify-icon>
						</button>
					{/if}
					{#if file.type?.startsWith('image/')}
						<button
							type="button"
							onclick={(e) => {
								e.stopPropagation();
								handleEditImage(file);
							}}
							class="absolute inset-s-1 top-8 flex h-6 w-6 items-center justify-center rounded-full border-none bg-surface-900/50 text-white transition-colors hover:bg-surface-900/75"
							aria-label={`Edit image ${file.name}`}
							title="Edit image"
						>
							<iconify-icon icon="mdi:tune-variant" width="13"></iconify-icon>
						</button>
					{/if}
					<button
						type="button"
						onclick={() => removeFile(file._id)}
						class="absolute inset-e-1 top-1 flex h-6 w-6 items-center justify-center rounded-full border-none bg-surface-900/50 text-white transition-colors hover:bg-surface-900/75"
						aria-label={builder_remove()}
						title={builder_remove()}
					>
						×
					</button>
				</div>
			{/each}
		</div>
	{/if}

	<button
		type="button"
		onpointerenter={() => void loadMediaLibraryModal()}
		onclick={openMediaLibrary}
		class="w-full rounded border-none bg-surface-500/10 p-3 text-start transition-colors hover:bg-(--admin-bg-chip) dark:hover:bg-surface-600"
	>
		<span class="block text-center font-medium">
			{selectedFiles.length > 0
				? field.placeholder || 'Change Media'
				: field.placeholder || '+ Add Media'}
		</span>
	</button>

	{#if error}
		<p class="absolute -bottom-4 inset-s-0 w-full text-center text-xs text-error-500" role="alert">
			{error}
		</p>
	{/if}
</div>

{#if showMediaLibrary}
	<Portal>
		<div class="fixed inset-0 z-99999 bg-black/70 p-4 backdrop-blur-sm">
			<div
				class="flex h-full w-full overflow-hidden rounded border border-(--admin-border-default) bg-(--admin-bg-overlay) shadow-2xl"
			>
				<svelte:boundary>
					{const { default: MediaLibraryModal } = await loadMediaLibraryModal()}
					<MediaLibraryModal
						standalone={true}
						allowedTypes={(field.allowedTypes as string[] | undefined) ?? []}
						folder={((field as { folder?: string }).folder ??
							(collectionName
								? `collections/${collectionName.toLowerCase()}`
								: tenantId || 'global')) as string}
						onConfirm={handleMediaSelection}
						onClose={closeMediaLibrary}
					/>
				</svelte:boundary>
			</div>
		</div>
	</Portal>
{/if}

{#if focalPointPluginEnabled && aspectPreviewFile}
	<svelte:boundary>
		{const { default: AspectPreviewModal } = await loadAspectPreviewModal()}
		<AspectPreviewModal
			media={{
				_id: aspectPreviewFile._id,
				url: aspectPreviewFile.url,
				thumbnails: { md: { url: aspectPreviewFile.thumbnailUrl } },
				filename: aspectPreviewFile.name
			}}
			show={aspectPreviewFile !== null}
			onClose={() => {
				aspectPreviewFile = null;
			}}
		/>
	</svelte:boundary>
{/if}

<style>
	/* Neutral checkerboard so transparent PNGs read against any admin theme. */
	.media-widget-checkerboard {
		background-color: color-mix(in srgb, var(--admin-bg-card, #ffffff) 92%, black);
		background-image:
			linear-gradient(
				45deg,
				color-mix(in srgb, var(--admin-border-default, #e5e7eb) 55%, transparent) 25%,
				transparent 25%
			),
			linear-gradient(
				-45deg,
				color-mix(in srgb, var(--admin-border-default, #e5e7eb) 55%, transparent) 25%,
				transparent 25%
			),
			linear-gradient(
				45deg,
				transparent 75%,
				color-mix(in srgb, var(--admin-border-default, #e5e7eb) 55%, transparent) 75%
			),
			linear-gradient(
				-45deg,
				transparent 75%,
				color-mix(in srgb, var(--admin-border-default, #e5e7eb) 55%, transparent) 75%
			);
		background-size: 12px 12px;
		background-position:
			0 0,
			0 6px,
			6px -6px,
			-6px 0;
	}
</style>
