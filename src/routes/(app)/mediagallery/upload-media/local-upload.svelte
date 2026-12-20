<!--
@files src/routes/(app)/mediagallery/upload-media/local-upload.svelte
@component
**Local media upload queue and drop zone**

## Props
- `folder`: Target virtual folder (`global` keeps the media root).
- `onUploadComplete`: Called after a successful batch (the parent owns navigation).

### Features:
- Drag and drop file upload with a full-height, non-clipped drop zone
- File validation (size + the shared server upload allowlist) and duplicate detection
- Per-file outcomes: a rejected file no longer hides the rest of the queue
- Synchronous image/audio previews (no missing thumbnails on first paint)
- Shared `formatBytes` / MIME-subtype labels with the media gallery
- File upload progress and cancel
-->

<script lang="ts">
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { logger } from '@utils/logger';
	import { formatBytes } from '@utils/file';
	import { getMimeType, isAllowedUploadMime, MEDIA_UPLOAD_ACCEPT } from '@utils/media/media-utils';
	import { MEDIA_MAX_UPLOAD_BYTES } from '@utils/media/media-upload-limits';
	import { SvelteSet } from 'svelte/reactivity';
	import { optimizeImage } from '@src/utils/media/canvas-image-optimizer';
	import { browserOptimizationSupported } from '@utils/media/media-format';
	import { uploadMediaFilesHandle } from '@utils/media/upload-client';
	import Button from '@components/ui/button.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import {
		button_cancel,
		button_dismiss,
		button_retry,
		common_error,
		common_input,
		mediagallery_add_files,
		mediagallery_browse_files,
		mediagallery_cancel_upload,
		mediagallery_clear_queue,
		mediagallery_drag_files_hint,
		mediagallery_dropzone_aria,
		mediagallery_file,
		mediagallery_files,
		mediagallery_max_file_size,
		mediagallery_multiple_files,
		mediagallery_optimize_before_upload,
		mediagallery_queue_hint,
		mediagallery_remove_file,
		mediagallery_size,
		mediagallery_speed,
		mediagallery_upload_action,
		mediagallery_upload_progress,
		mediagallery_upload_title,
		useravatar_uploading
	} from '@src/paraglide/messages';

	interface Props {
		folder?: string;
		onUploadComplete?: () => void;
	}

	const { onUploadComplete = () => {}, folder = 'global' }: Props = $props();

	interface QueuedFile {
		file: File;
		key: string;
		previewUrl?: string;
	}

	interface UploadFailureItem {
		name: string;
		reason: string;
		retryable: boolean;
	}

	let files = $state<QueuedFile[]>([]);
	let uploadErrors = $state<UploadFailureItem[]>([]);
	let input: HTMLInputElement | null = $state(null);
	let uploadProgress = $state(0);
	let uploadSpeed = $state(0);
	let uploadFileLabel = $state('');
	let isUploading = $state(false);
	let uploadCancel: (() => void) | null = $state(null);
	let optimizeBeforeUpload = $state(true); // Default to on for 2026 performance
	let dragActive = $state(false);

	const hasRetryableErrors = $derived(
		files.length > 0 && uploadErrors.some((entry) => entry.retryable)
	);

	/** Translate raw HTTP/XHR/storage errors into plain-English guidance. */
	function formatUploadFailureReason(raw?: string): string {
		const message = (raw ?? '').trim();
		if (/413|payload too large|exceeds maximum|too large/i.test(message)) {
			return `File exceeds the ${MAX_FILE_SIZE_MB} MB size limit. Compress or resize the file and try again.`;
		}
		if (/415|unsupported|not an allowed|invalid file type|mime/i.test(message)) {
			return 'Unsupported file type. Allowed formats include images, video, audio, PDF, CSV, and archives.';
		}
		if (/\b403\b|permission|forbidden/i.test(message)) {
			return 'You do not have permission to upload media here. Contact an administrator if you need media write access.';
		}
		if (/\b401\b|unauthorized|session expired/i.test(message)) {
			return 'Your session has expired. Sign in again and retry the upload.';
		}
		if (/duplicate|already exists/i.test(message)) {
			return 'A file with this name or content already exists in the media library.';
		}
		if (/network error|failed to fetch|offline|timeout|timed out/i.test(message)) {
			return 'Connection interrupted during upload. Check your network and try again.';
		}
		if (/\b5\d\d\b|internal server|non-json/i.test(message)) {
			return 'The server encountered an error while saving this file. Please try again.';
		}
		if (message && !/^upload failed \(\d+\)$/i.test(message)) {
			return message;
		}
		return 'Upload could not be completed. Please try again.';
	}

	function dismissUploadErrors() {
		uploadErrors = [];
	}

	/** Duplicate guard — the array itself is the rendered state. */
	const fileSet = new SvelteSet<string>();

	const MAX_FILE_SIZE = MEDIA_MAX_UPLOAD_BYTES;
	const MAX_FILE_SIZE_MB = MEDIA_MAX_UPLOAD_BYTES / 1024 / 1024;

	function fileKey(file: File): string {
		return `${file.name}-${file.size}`;
	}

	/**
	 * Create the preview URL while the file is being queued (synchronously).
	 * The previous `$effect`-driven SvelteMap filled after the render that
	 * needed it, so the first frame showed a broken-image icon.
	 */
	function createPreview(file: File): string | undefined {
		if (file.type?.startsWith('image/') || file.type?.startsWith('audio/')) {
			return URL.createObjectURL(file);
		}
		return undefined;
	}

	function revokePreview(entry: QueuedFile): void {
		if (entry.previewUrl?.startsWith('blob:')) {
			URL.revokeObjectURL(entry.previewUrl);
		}
	}

	function revokeAllPreviews(): void {
		for (const entry of files) revokePreview(entry);
	}

	// Release blob URLs when the component unmounts.
	$effect(() => {
		return () => {
			for (const entry of files) {
				if (entry.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(entry.previewUrl);
			}
		};
	});

	/** Get icon string. */
	function getFileIcon(file: File): string {
		const fileExt = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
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
			default:
				return 'vscode-icons:file';
		}
	}

	/** Human-readable MIME subtype — same label the gallery tiles use. */
	function formatMimeType(mime: string | undefined = undefined): string {
		if (!mime) {
			return 'Unknown';
		}
		const parts = mime.split('/');
		return parts[1] ? parts[1].toUpperCase() : parts[0].toUpperCase();
	}

	function validateAndAddFiles(newFiles: File[]) {
		if (isUploading) return;
		if (!newFiles || newFiles.length === 0) {
			toast.warning({ description: 'No files selected or recognized for upload' });
			return;
		}

		const validFiles: QueuedFile[] = [];
		const rejected: UploadFailureItem[] = [];

		newFiles.forEach((file) => {
			const key = fileKey(file);
			// Same allowlist the server enforces; fall back to the extension when the
			// browser omits `File.type` so a valid `.webp` is not rejected client-side.
			const declaredMime = file.type || getMimeType(file.name) || '';
			if (file.size > MAX_FILE_SIZE) {
				rejected.push({
					name: file.name,
					reason: `Exceeds the ${MAX_FILE_SIZE_MB} MB size limit (${formatBytes(file.size)}). Compress or split the file before uploading.`,
					retryable: false
				});
			} else if (isAllowedUploadMime(declaredMime)) {
				if (!fileSet.has(key)) {
					validFiles.push({ file, key, previewUrl: createPreview(file) });
					fileSet.add(key);
				}
			} else {
				const typeHint = declaredMime || file.name.split('.').pop()?.toLowerCase() || 'unknown';
				rejected.push({
					name: file.name,
					reason: `Unsupported file type (${typeHint}). Upload an image, video, audio, PDF, CSV, or archive file.`,
					retryable: false
				});
			}
		});

		if (rejected.length > 0) {
			uploadErrors = rejected;
			toast.error({
				description: rejected.map((entry) => `${entry.name}: ${entry.reason}`).join('\n')
			});
		} else if (validFiles.length > 0) {
			uploadErrors = [];
		}

		if (validFiles.length > 0) {
			files = [...files, ...validFiles];
		} else if (rejected.length === 0) {
			toast.warning({ description: 'No new files to upload (all files already added)' });
		}
	}

	function handleFileDrop(event: DragEvent) {
		event.preventDefault();
		dragActive = false;
		if (isUploading) return;
		if (!event.dataTransfer || !event.dataTransfer.files || event.dataTransfer.files.length === 0) {
			toast.warning({ description: 'No files recognized in drop' });
			return;
		}
		validateAndAddFiles(Array.from(event.dataTransfer.files));
	}

	/** Paste images from the clipboard straight into the queue. */
	function handlePaste(event: ClipboardEvent) {
		if (isUploading) return;
		const target = event.target as HTMLElement | null;
		// Never steal a paste from a text field or rich-text editor.
		if (target?.closest('input, textarea, [contenteditable="true"]')) return;

		const pasted = Array.from(event.clipboardData?.files ?? []);
		if (pasted.length === 0) return;
		event.preventDefault();
		validateAndAddFiles(pasted);
	}

	function onChange() {
		if (isUploading || !input?.files) {
			return;
		}
		validateAndAddFiles(Array.from(input.files));
		if (input) {
			input.value = '';
		}
	}

	function handleDragOver(e: DragEvent) {
		e.preventDefault();
		e.stopPropagation();
		if (!isUploading) dragActive = true;
	}

	function handleDragLeave(e: DragEvent) {
		e.preventDefault();
		e.stopPropagation();
		dragActive = false;
	}

	function handleDeleteFile(entry: QueuedFile) {
		if (isUploading) return;
		files = files.filter((f) => f !== entry);
		fileSet.delete(entry.key);
		revokePreview(entry);
	}

	function handleCancel() {
		if (isUploading) return;
		revokeAllPreviews();
		files = [];
		fileSet.clear();
		uploadErrors = [];
	}

	const totalQueuedSize = $derived(files.reduce((sum, entry) => sum + entry.file.size, 0));

	async function uploadLocalFiles() {
		if (isUploading) return;
		if (files.length === 0) {
			toast.warning('No files selected for upload');
			return;
		}

		isUploading = true;
		uploadErrors = [];
		uploadProgress = 0;
		const startTime = Date.now();
		const sourceFiles = files.map((entry) => entry.file);

		// --- CLIENT-SIDE OPTIMIZATION STEP (Canvas 2D: downscale + WebP) ---
		let filesToUpload = [...sourceFiles];
		if (optimizeBeforeUpload) {
			const optimizingToastId = toast.info('Optimizing images before upload…');
			try {
				const optimized: File[] = [];
				for (const [index, file] of sourceFiles.entries()) {
					if (file.type.startsWith('image/') && browserOptimizationSupported(file.type)) {
						// A long preprocess must not look stuck at 0% — name the file being
						// optimized in the same label the progress panel uses.
						uploadFileLabel = `Optimizing ${index + 1}/${sourceFiles.length}: ${file.name}`;
						try {
							const result = await optimizeImage(file);
							optimized.push(result.file);
						} catch (err) {
							logger.warn(`Optimization failed for ${file.name}, using original.`, err);
							optimized.push(file);
						}
					} else {
						optimized.push(file);
					}
				}
				filesToUpload = optimized;
			} finally {
				toast.close(optimizingToastId);
			}
		}

		const controller = new AbortController();
		let lastProgressLoaded = 0;
		const handle = uploadMediaFilesHandle(filesToUpload, {
			formActionUrl: '/mediagallery?/upload',
			folder,
			sequential: filesToUpload.length > 1,
			signal: controller.signal,
			onProgress: (percent) => {
				uploadProgress = percent;
				const currentTime = Date.now();
				const timeDiff = (currentTime - startTime) / 1000;
				const estimatedLoaded =
					(percent / 100) * filesToUpload.reduce((sum, file) => sum + file.size, 0);
				const loadedDiff = estimatedLoaded - lastProgressLoaded;
				uploadSpeed = timeDiff > 0 ? loadedDiff / timeDiff : 0;
				lastProgressLoaded = estimatedLoaded;
			},
			onFileProgress: (fp) => {
				uploadProgress = fp.overallPercent;
				uploadFileLabel =
					filesToUpload.length > 1
						? `${fp.fileIndex + 1}/${fp.fileCount}: ${fp.fileName}`
						: fp.fileName;
			}
		});
		uploadCancel = () => {
			controller.abort();
			handle.cancel();
		};

		try {
			const result = await handle.promise;

			if (result.aborted) {
				toast.info('Upload cancelled');
				return;
			}

			// Sequential uploads continue past a rejected file, so `files` is the
			// per-file outcome list. Report it honestly and keep only the failures
			// in the queue for a retry.
			const outcomes = result.files ?? [];
			const uploaded = outcomes.filter((outcome) => outcome.success).length;
			const reported = outcomes.length || sourceFiles.length;

			if (uploaded > 0) {
				const kept: QueuedFile[] = [];
				files.forEach((entry, index) => {
					if (outcomes[index]?.success) {
						fileSet.delete(entry.key);
						revokePreview(entry);
					} else {
						kept.push(entry);
					}
				});
				files = kept;
			}

			if (result.success) {
				toast.success(
					reported > 1 ? `${reported} files uploaded successfully` : 'File uploaded successfully'
				);
				revokeAllPreviews();
				files = [];
				fileSet.clear();
				uploadErrors = [];
				// The parent owns navigation — one redirect, not two.
				onUploadComplete();
			} else if (uploaded > 0) {
				const failedEntries: UploadFailureItem[] = outcomes
					.filter((outcome) => !outcome.success)
					.map((outcome) => ({
						name: outcome.name,
						reason: formatUploadFailureReason(outcome.message),
						retryable: true
					}));
				uploadErrors =
					failedEntries.length > 0
						? failedEntries
						: files.map((entry) => ({
								name: entry.file.name,
								reason: formatUploadFailureReason(result.message),
								retryable: true
							}));
				toast.warning(
					`${uploaded} of ${reported} files uploaded — ${reported - uploaded} failed and ${reported - uploaded === 1 ? 'stays' : 'stay'} in the queue.`
				);
			} else {
				const failedEntries: UploadFailureItem[] = outcomes
					.filter((outcome) => !outcome.success)
					.map((outcome) => ({
						name: outcome.name,
						reason: formatUploadFailureReason(outcome.message),
						retryable: true
					}));
				const reason = formatUploadFailureReason(result.message);
				uploadErrors =
					failedEntries.length > 0
						? failedEntries
						: sourceFiles.map((file) => ({
								name: file.name,
								reason,
								retryable: true
							}));
				toast.error({ description: reason });
			}
		} catch (error) {
			logger.error('Error uploading files:', error);
			const reason = formatUploadFailureReason(error instanceof Error ? error.message : undefined);
			uploadErrors = sourceFiles.map((file) => ({
				name: file.name,
				reason,
				retryable: true
			}));
			toast.error({ description: reason });
		} finally {
			isUploading = false;
			uploadCancel = null;
			uploadProgress = 0;
			uploadFileLabel = '';
		}
	}
</script>

<svelte:window onpaste={handlePaste} />

{#if uploadErrors.length > 0}
	<div
		class="preset-tonal-error mb-4 rounded-(--admin-radius-card) border border-error-500/30 p-4 text-sm dark:border-error-500/40"
		role="alert"
		data-testid="local-upload-errors"
	>
		<div class="flex items-start justify-between gap-3">
			<div class="flex min-w-0 flex-1 items-start gap-2.5">
				<iconify-icon
					icon="mdi:alert-circle-outline"
					width="20"
					class="mt-0.5 shrink-0"
					aria-hidden="true"
				></iconify-icon>
				<div class="min-w-0 flex-1 space-y-2">
					<p class="font-semibold">{common_error()}</p>
					<ul class="list-disc space-y-1 ps-4 text-xs">
						{#each uploadErrors as failure, index (`${failure.name}-${index}`)}
							<li class="wrap-break-word">
								<strong class="font-semibold">{failure.name}</strong>: {failure.reason}
							</li>
						{/each}
					</ul>
				</div>
			</div>
			<div class="flex shrink-0 items-center gap-1.5">
				{#if hasRetryableErrors}
					<Button
						variant="primary"
						size="sm"
						type="button"
						leadingIcon="mdi:refresh"
						onclick={uploadLocalFiles}
						disabled={isUploading}
						aria-busy={isUploading}
						data-testid="local-upload-retry"
					>
						{button_retry()}
					</Button>
				{/if}
				<Button
					variant="outline"
					size="sm"
					type="button"
					onclick={dismissUploadErrors}
					data-testid="local-upload-dismiss"
				>
					{button_dismiss()}
				</Button>
			</div>
		</div>
	</div>
{/if}

{#if files.length === 0}
	<!-- Drop Zone State -->
	<div
		ondrop={handleFileDrop}
		ondragover={handleDragOver}
		ondragleave={handleDragLeave}
		class="mt-2 flex min-h-56 w-full max-w-full select-none flex-col items-center justify-center gap-4 rounded-lg border-2 border-dashed px-4 py-6 transition-colors sm:flex-row {dragActive
			? 'border-tertiary-500 bg-tertiary-500/10'
			: 'border-surface-500/40 bg-(--admin-bg-card) dark:border-surface-500 dark:bg-surface-800'}"
		role="region"
		aria-label={mediagallery_dropzone_aria()}
		data-testid="media-upload-dropzone"
	>
		<div class="flex w-full flex-col items-center gap-4 p-2 sm:flex-row sm:p-4">
			<iconify-icon
				icon="fa6-solid:file-arrow-up"
				width={32}
				class="shrink-0 text-(--admin-text-muted) sm:w-12"
				aria-hidden="true"
			></iconify-icon>

			<div class="min-w-0 flex-1 space-y-4 text-center sm:text-start">
				<div class="space-y-1">
					<p class="font-bold text-tertiary-600 dark:text-primary-400">
						{mediagallery_upload_title()}
					</p>
					<p class="text-sm text-(--admin-text-body)">{mediagallery_drag_files_hint()}</p>
				</div>

				<div class="mt-2 flex justify-center sm:justify-start">
					<Checkbox
						size="sm"
						bind:checked={optimizeBeforeUpload}
						label={mediagallery_optimize_before_upload()}
					/>
				</div>

				<p class="text-sm text-(--admin-text-muted)">{mediagallery_multiple_files()}</p>

				<Button
					variant="tertiary"
					type="button"
					onclick={() => input?.click()}
					disabled={isUploading}
					class="mt-3"
					data-testid="media-upload-browse"
				>
					{mediagallery_browse_files()}
				</Button>

				<p class="mt-2 text-sm font-medium text-tertiary-600 dark:text-primary-400">
					{mediagallery_max_file_size()}
				</p>
			</div>
		</div>

		<!-- File Input -->
		<input
			bind:this={input}
			type="file"
			class="sr-only"
			hidden
			multiple
			accept={MEDIA_UPLOAD_ACCEPT}
			onchange={onChange}
			aria-hidden="true"
			tabindex="-1"
			aria-label={common_input()}
		/>
	</div>
{:else}
	<div class="mb-5 flex flex-wrap items-center justify-between gap-2 text-center sm:text-start">
		<p class="text-tertiary-600 dark:text-primary-400" aria-live="polite">
			{mediagallery_queue_hint()}
		</p>
		<p class="text-xs text-(--admin-text-muted)" data-testid="media-upload-summary">
			{files.length}
			{files.length === 1 ? mediagallery_file() : mediagallery_files()} ·
			{formatBytes(totalQueuedSize)}
		</p>
		<Button
			variant="ghost"
			size="sm"
			type="button"
			onclick={handleCancel}
			disabled={isUploading}
			class="shrink-0"
		>
			{mediagallery_clear_queue()}
		</Button>
	</div>
	<!-- Grid View State -->
	<div class="flex flex-col space-y-4 pb-2">
		<!-- File Grid -->
		<div class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
			{#each files as entry (entry.key)}
				{const file = $derived(entry.file)}
				{const iconName = $derived(getFileIcon(file))}

				<div
					class="group relative flex flex-col overflow-hidden rounded-lg border border-surface-500/30 shadow-sm transition-all hover:shadow-md dark:border-surface-500/40"
					data-testid="media-upload-queued"
				>
					<!-- Delete button -->
					<div class="absolute inset-e-1 top-1 z-10 flex shadow-sm">
						<SystemTooltip title={mediagallery_remove_file()} positioning={{ placement: 'top' }}>
							<Button
								variant="ghost"
								type="button"
								onclick={() => handleDeleteFile(entry)}
								disabled={isUploading}
								aria-label={`${mediagallery_remove_file()} ${file.name}`}
								class="p-0! min-w-0 bg-error-500 rounded-full"
							>
								<iconify-icon
									icon="material-symbols:delete"
									width={24}
									class="text-white"
									aria-hidden="true"
								></iconify-icon>
							</Button>
						</SystemTooltip>
					</div>

					<!-- Preview -->
					<div class="media-queue-checkerboard flex aspect-square items-center justify-center">
						{#if file.type?.startsWith('image/') && entry.previewUrl}
							<img
								src={entry.previewUrl}
								alt={file.name}
								title={file.name}
								class="h-full w-full object-contain"
								loading="lazy"
								decoding="async"
								data-testid="media-upload-preview"
							/>
						{:else if file.type?.startsWith('audio/') && entry.previewUrl}
							<audio controls class="max-w-full">
								<source src={entry.previewUrl} type={file.type} />
							</audio>
						{:else}
							<iconify-icon
								icon={iconName}
								width="48"
								class="text-(--admin-text-muted)"
								aria-hidden="true"
							></iconify-icon>
						{/if}
					</div>

					<!-- Media Filename -->
					<div class="flex h-10 w-full flex-col justify-center px-2 py-1 text-center">
						<SystemTooltip title={file.name} positioning={{ placement: 'top' }}>
							<div
								class="text-xs font-bold leading-tight line-clamp-2 overflow-hidden overflow-wrap-anywhere"
							>
								{file.name}
							</div>
						</SystemTooltip>
					</div>

					<!-- Media Type & Size (Footer) — mirrors the gallery tile labels -->
					<div class="flex items-center justify-between gap-1 p-1">
						<SystemTooltip title={file.type} positioning={{ placement: 'top' }}>
							<span
								class="flex items-center gap-1 overflow-hidden rounded-full bg-tertiary-600 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white dark:bg-primary-500 dark:text-surface-950"
							>
								<iconify-icon icon={iconName} width="12" aria-hidden="true"></iconify-icon>
								<span class="truncate">{formatMimeType(file.type)}</span>
							</span>
						</SystemTooltip>
						<SystemTooltip title={mediagallery_size()} positioning={{ placement: 'top' }}>
							<span
								class="shrink-0 rounded-full bg-tertiary-600 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-white dark:bg-primary-500 dark:text-surface-950"
							>
								{formatBytes(file.size)}
							</span>
						</SystemTooltip>
					</div>
				</div>
			{/each}

			<!-- Add File Card -->
			<Button
				variant="surface"
				type="button"
				onclick={() => input?.click()}
				disabled={isUploading}
				class="flex h-auto! min-h-0 w-full flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-(--admin-border-default) py-4 whitespace-normal"
				data-testid="media-upload-add-files"
			>
				<iconify-icon icon="mingcute:add-fill" width={24} aria-hidden="true"></iconify-icon>
				<span class="text-center text-sm font-bold leading-tight">{mediagallery_add_files()}</span>
			</Button>
		</div>

		<!-- Hidden Input for Add Card -->
		<input
			bind:this={input}
			type="file"
			class="hidden"
			multiple
			accept={MEDIA_UPLOAD_ACCEPT}
			onchange={onChange}
			aria-label={common_input()}
		/>

		<!-- Actions Footer -->
		<div
			class="flex items-center justify-between gap-3 border-t border-surface-500/30 pt-4 dark:border-surface-500/40"
		>
			<Button variant="outline" type="button" onclick={handleCancel} disabled={isUploading}>
				{button_cancel()}
			</Button>
			<Button
				variant="tertiary"
				type="button"
				onclick={uploadLocalFiles}
				disabled={isUploading}
				aria-busy={isUploading}
				class="min-w-0"
				data-testid="media-upload-submit"
			>
				{#if isUploading}
					<iconify-icon
						icon="eos-icons:loading"
						width={24}
						class="animate-spin motion-reduce:animate-none"
						aria-hidden="true"
					></iconify-icon>
					<span class="whitespace-nowrap">{useravatar_uploading()} {uploadProgress}%</span>
				{:else}
					<iconify-icon icon="mingcute:check-fill" width={24} aria-hidden="true"></iconify-icon>
					<span class="whitespace-nowrap">
						{mediagallery_upload_action()}
						{files.length}{' '}{files.length !== 1 ? mediagallery_files() : mediagallery_file()}
					</span>
				{/if}
			</Button>
		</div>
	</div>
{/if}

<!-- Upload Progress -->
{#if isUploading}
	<div
		class="mt-4 w-full rounded-lg border border-surface-500 bg-surface-500/10 p-4 dark:bg-surface-700"
	>
		<div
			class="mb-2 h-2 w-full overflow-hidden rounded-full bg-surface-300 dark:bg-surface-600"
			role="progressbar"
			aria-label={mediagallery_upload_progress()}
			aria-valuenow={uploadProgress}
			aria-valuemin={0}
			aria-valuemax={100}
		>
			<div
				class="h-full bg-tertiary-600 transition-all duration-300 dark:bg-primary-500"
				style="width: {uploadProgress}%"
			></div>
		</div>
		<div
			class="flex flex-wrap items-center justify-between gap-2 text-xs text-(--admin-text-muted) dark:text-surface-50"
		>
			<span>{mediagallery_speed()} {formatBytes(uploadSpeed)}/s</span>
			{#if uploadFileLabel}
				<span class="max-w-48 truncate" title={uploadFileLabel}>{uploadFileLabel}</span>
			{/if}
			<span class="tabular-nums font-medium">{uploadProgress}%</span>
			<Button
				variant="outline"
				size="sm"
				type="button"
				onclick={() => uploadCancel?.()}
				aria-label={mediagallery_cancel_upload()}
			>
				{button_cancel()}
			</Button>
		</div>
	</div>
{/if}

<style>
	.media-queue-checkerboard {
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
