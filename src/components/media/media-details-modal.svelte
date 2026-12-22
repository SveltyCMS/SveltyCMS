<!--
@file src/components/media/media-details-modal.svelte
@component
**Interactive asset control center for Media Details, Versioning, Usage References, and Share management**

### Features:
- Dynamic tabbed navigation (Info, Versioning, References, Sharing)
- Version history listing with upload, restore, and direct download links
- Live scan for collection references and usage
- Password-secured expiring link generator with clipboard integration
- High-fidelity visual previews for Images, Audio, Video, and Documents
- Adaptive HLS playback when `metadata.hls.master` exists (native HLS or hls.js)
- Inline video transcoding to HLS/MP4 via `POST /api/media/transcode`
- On-device AI alt-text generation with confirm-before-replace and undo
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Tabs from '@components/ui/tabs.svelte';
	import Image from '@components/ui/image.svelte';
	import Modal from '@components/ui/modal.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';

	const loadDocumentPreview = memoizeLazyLoader(
		() => import('@components/media/document-preview.svelte')
	);
	const loadHlsVideoPlayer = memoizeLazyLoader(
		() => import('@components/media/hls-video-player.svelte')
	);
	const loadTranscodeModal = memoizeLazyLoader(
		() => import('@components/media/transcode-modal.svelte')
	);
	import { fade } from 'svelte/transition';
	import { tick } from 'svelte';
	import { formatBytes } from '@utils/file';
	import { toast } from '@src/stores/toast.svelte.ts';
	import {
		hasMediaWriteAccess,
		mediaDisplayUrl,
		mediaThumbnailUrl,
		mediaUrl
	} from '@utils/media/media-utils';
	import { debounce } from '@utils/debounce';
	import { refreshAll } from '$app/navigation';
	import { page } from '$app/state';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { formatDate, formatDateTime } from '@utils/format-date';
	import { normalizeProcessingStatus } from '@utils/media/media-values';
	import type { MediaItem } from '@src/utils/media/media-models';
	import type { AltTextResult } from '@src/services/ai-client/types';
	import { logger } from '@utils/logger';
	import Tooltip from '@components/ui/tooltip.svelte';
	import {
		mediagallery_alt_backend_on_device,
		mediagallery_alt_backend_server,
		mediagallery_alt_generate,
		mediagallery_alt_generate_failed,
		mediagallery_alt_generate_hint,
		mediagallery_alt_generating,
		mediagallery_alt_image_load_failed,
		mediagallery_alt_keep_current,
		mediagallery_alt_no_result,
		mediagallery_alt_source,
		mediagallery_alt_suggestion,
		mediagallery_alt_undo,
		mediagallery_alt_undo_aria,
		mediagallery_alt_use_suggestion,
		media_root_title
	} from '@src/paraglide/messages';

	// Props
	let {
		file = $bindable(null),
		onUpdate = () => {},
		onEdit = undefined,
		onDelete = undefined,
		close = () => {}
	}: {
		file: any;
		onUpdate?: (updatedFile: any) => void;
		onEdit?: (file: any) => void;
		onDelete?: (file: any) => void;
		close?: () => void;
	} = $props();

	/**
	 * Preview source. The preview box is capped at ~20rem, so the `md` variant drives
	 * `src` and `srcset` adds `lg` for high-DPI displays — a multi-megabyte original
	 * must never be fetched to paint a thumbnail-sized box. `mediaUrl()` stays on the
	 * download and playback paths further down, where the original is deliberate.
	 */
	const previewAsset = $derived(
		file ? { ...file, url: mediaDisplayUrl(file, 'md') || file.url || '' } : undefined
	);

	/**
	 * Missing-blob guard: the DB row can outlive its storage object (cleanup, moved
	 * folder, old tenant). Key the failure to the current preview URL so switching
	 * assets clears it without a state-writing effect.
	 */
	const previewKey = $derived(`${file?._id ?? ''}:${previewAsset?.url ?? ''}`);
	let failedPreviewKey = $state<string | null>(null);
	const previewUnavailable = $derived(failedPreviewKey === previewKey || !previewAsset?.url);

	/**
	 * Document viewer payload (PDF / CSV / Office). URLs resolve here so the child stays
	 * free of media-model types; `thumbnailUrl` comes from `mediaThumbnailUrl()` and
	 * therefore never falls back to the original — an `<img>` pointed at a .docx is a
	 * broken image, not a preview.
	 */
	const documentPreview = $derived(
		file
			? {
					fileId: typeof file._id === 'string' ? file._id : '',
					filename: typeof file.filename === 'string' ? file.filename : 'Document',
					mimeType: typeof file.mimeType === 'string' ? file.mimeType : undefined,
					url: mediaUrl(file),
					thumbnailUrl: mediaThumbnailUrl(file, 'md') || mediaThumbnailUrl(file, 'thumbnail'),
					mimeLabel: formatMime(file.mimeType)
				}
			: undefined
	);

	/** Focal point framing — applies to the derivative preview exactly as to the original. */
	const previewObjectPosition = $derived(
		file?.metadata?.focalPoint
			? `${file.metadata.focalPoint.x}% ${file.metadata.focalPoint.y}%`
			: 'center'
	);

	/** Derivative pipeline state — legacy rows without the field are treated as ready. */
	const processingStatus = $derived(
		normalizeProcessingStatus(file?.metadata?.processingStatus) ?? 'ready'
	);

	/** Master playlist produced by `POST /api/media/transcode` (format: HLS). */
	const hlsMaster = $derived(
		typeof file?.metadata?.hls?.master === 'string' && file.metadata.hls.master.length > 0
			? (file.metadata.hls.master as string)
			: null
	);

	/** Poster for the video surface — a derivative thumbnail, never the video file. */
	const videoPoster = $derived(
		file
			? ((file.thumbnailUrl ??
					file.thumbnails?.thumbnail?.url ??
					file.thumbnails?.sm?.url ??
					(typeof file.metadata?.placeholder === 'string'
						? file.metadata.placeholder
						: undefined)) as string | undefined)
			: undefined
	);

	const transcodeStatus = $derived(
		(typeof file?.metadata?.transcode?.status === 'string'
			? file.metadata.transcode.status
			: null) as 'processing' | 'ready' | 'failed' | null
	);

	/** Video transcoding panel — opens as a nested dialog above this one. */
	let showTranscode = $state(false);

	/**
	 * Narrow slice of the layout snapshot the AI action needs. Every `(app)` page
	 * already receives `isAdmin` + the user record; role-derived grants leave
	 * `user.permissions` empty, so an empty list is not treated as a denial —
	 * `PATCH /api/media/:id` stays the authority and reports 403 through the toast.
	 */
	/**
	 * Whether this session may persist metadata. `onEdit`/`onDelete` are the write
	 * channel the modal already receives (a read-only embed omits them); the
	 * permission list sharpens the answer when the layout snapshot exposes one.
	 * This gates the AI affordance only — it never replaces server-side RBAC.
	 */
	const canWriteMedia = $derived.by(() => {
		if (!onEdit && !onDelete) return false;
		return hasMediaWriteAccess(page.data);
	});

	const canGenerateAltText = $derived(file?.type === 'image' && canWriteMedia);

	/**
	 * Adopt the record the PATCH returned, or keep the open one.
	 *
	 * `PATCH /api/media/:id` answers with `{ success, data: <record> }`. The old
	 * `file = body?.data ?? body ?? file` adopted the *envelope* whenever `data` was
	 * missing (`{ success: true }`), which replaced the open asset with an object
	 * that has no `_id`/`filename` — the modal blanked on the first alt-text save.
	 * A payload that carries no `_id` can never replace the record, and the stored
	 * row is merged over the tile-shaped object so the gallery-only view fields
	 * (`type`, `thumbnail`, `name`) the row does not store survive the save.
	 */
	function adoptSavedFile(body: unknown, metadataPatch: Record<string, unknown>): unknown {
		const payload = (body as { data?: unknown } | null | undefined)?.data;
		const record =
			payload && typeof payload === 'object' && '_id' in (payload as Record<string, unknown>)
				? (payload as Record<string, unknown>)
				: null;
		const withDimensions = (target: Record<string, unknown>): Record<string, unknown> => {
			const meta = target.metadata as Record<string, unknown> | undefined;
			if (typeof meta?.width === 'number') target.width = meta.width;
			if (typeof meta?.height === 'number') target.height = meta.height;
			return target;
		};
		if (!file) return record ? withDimensions({ ...record }) : file;
		if (!record) {
			return withDimensions({
				...file,
				metadata: { ...file.metadata, ...metadataPatch }
			});
		}

		const merged: Record<string, unknown> = { ...file };
		for (const [key, value] of Object.entries(record)) {
			if (value !== undefined) merged[key] = value;
		}
		return withDimensions(merged);
	}

	// Tab State
	let activeTab = $state<'info' | 'versions' | 'references' | 'share'>('info');

	// Info Tab State
	let newTagInput = $state('');
	let isSavingTags = $state(false);

	// Inline editable asset fields
	let isEditingName = $state(false);
	let editName = $state('');
	let nameSaveStatus = $state<'idle' | 'saving' | 'saved'>('idle');

	let isEditingAlt = $state(false);
	let editAlt = $state('');
	let altSaveStatus = $state<'idle' | 'saving' | 'saved'>('idle');
	let altInputEl = $state<HTMLInputElement | null>(null);

	// AI alt-text generation — client-side inference, persisted by `debouncedSaveAlt`.
	let isGeneratingAlt = $state(false);
	/** Pending suggestion shown when the field already had text (never overwrite silently). */
	let altSuggestion = $state<AltTextResult | null>(null);
	/** Provenance of the last applied generation (backend badge). */
	let lastAltGeneration = $state<AltTextResult | null>(null);
	/** Value before the last applied generation; `null` when there is nothing to undo. */
	let altUndoValue = $state<string | null>(null);

	let isEditingCaption = $state(false);
	let editCaption = $state('');
	let captionSaveStatus = $state<'idle' | 'saving' | 'saved'>('idle');
	let captionInputEl = $state<HTMLInputElement | null>(null);

	// 🛡️ Debounced auto-save: fires 300ms after user stops typing.
	// Eliminates the manual-save-button antipattern (aphex #246).
	const debouncedSaveAlt = debounce.create(async () => {
		if (!file?._id || !isEditingAlt) return;
		altSaveStatus = 'saving';
		try {
			const response = await fetch(`/api/media/${file._id}`, {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ metadata: { ...file.metadata, alt: editAlt } })
			});
			const body = await response.json();
			if (response.ok) {
				file = adoptSavedFile(body, { alt: editAlt });
				onUpdate(file);
				altSaveStatus = 'saved';
			} else {
				toast.error(body?.error || 'Failed to save alt text');
				altSaveStatus = 'idle';
			}
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Failed to save alt text');
			altSaveStatus = 'idle';
		}
	}, 300);

	const debouncedSaveName = debounce.create(async () => {
		if (!file?._id || !isEditingName) return;
		nameSaveStatus = 'saving';
		try {
			const response = await fetch(`/api/media/${file._id}`, {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ metadata: { ...file.metadata, name: editName } })
			});
			const body = await response.json();
			if (response.ok) {
				file = adoptSavedFile(body, { name: editName });
				onUpdate(file);
				nameSaveStatus = 'saved';
			} else {
				toast.error(body?.error || 'Failed to save name');
				nameSaveStatus = 'idle';
			}
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Failed to save name');
			nameSaveStatus = 'idle';
		}
	}, 300);

	const debouncedSaveCaption = debounce.create(async () => {
		if (!file?._id || !isEditingCaption) return;
		captionSaveStatus = 'saving';
		try {
			const response = await fetch(`/api/media/${file._id}`, {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ metadata: { ...file.metadata, caption: editCaption } })
			});
			const body = await response.json();
			if (response.ok) {
				file = adoptSavedFile(body, { caption: editCaption });
				onUpdate(file);
				captionSaveStatus = 'saved';
			} else {
				toast.error(body?.error || 'Failed to save caption');
				captionSaveStatus = 'idle';
			}
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Failed to save caption');
			captionSaveStatus = 'idle';
		}
	}, 300);

	// Versions Tab State
	let isUploadingVersion = $state(false);
	let isRestoringVersion = $state(false);
	let isComparingVersions = $state(false);
	let compareFrom = $state('');
	let compareTo = $state('');
	let compareResult = $state<{
		changes: Array<{ field: string; type: string; oldValue?: unknown; newValue?: unknown }>;
		contentChanged: boolean;
		metadataChanged: boolean;
		sizeDifference: number;
		fromVersion: number;
		toVersion: number;
	} | null>(null);
	let fileInputEl = $state<HTMLInputElement | null>(null);

	const versionOptions = $derived(
		(file?.versions || []).map((ver: { version: number; size: number; createdAt: string }) => ({
			value: String(ver.version),
			label: `v${ver.version} · ${formatBytes(ver.size)} · ${formatDate(ver.createdAt)}`
		}))
	);

	// References Tab State
	let isScanningRefs = $state(false);
	type UsageReference = {
		entryId: string;
		collection?: string;
		collectionName?: string;
		collectionId?: string;
		field?: string;
		fieldPath?: string;
		fieldName?: string;
		entryName?: string;
	};
	let references = $state<UsageReference[]>([]);

	// Share Tab State
	let expiryHours = $state<number | null>(24);
	let expiryHoursValue = $state('24');

	function handleExpiryChange(val: string) {
		expiryHours = val === 'never' ? null : Number(val);
	}
	let sharePassword = $state('');
	let isCreatingShare = $state(false);

	// Helper for MIME display
	function formatMime(mime: string | undefined = undefined) {
		if (!mime) return 'Unknown';
		return mime.split('/')[1]?.toUpperCase() || mime.toUpperCase();
	}

	// Load references automatically when tab switches to references
	$effect(() => {
		if (activeTab === 'references' && file?._id) {
			scanReferences();
		}
	});

	// ── Inline editable asset field helpers ─────────────────────────────────────
	// Only the "start editing" setters remain: saving is handled by the debounced
	// auto-save above (debouncedSaveName/Alt/Caption + *SaveStatus). The old manual
	// saveName/saveAlt/saveCaption were left behind by a merge — unreferenced, and
	// still assigning isSavingName/Alt/Caption flags that no longer exist.
	function startEditName() {
		editName = file.metadata?.name || file.filename || '';
		isEditingName = true;
	}

	async function startEditAlt() {
		editAlt = file.metadata?.alt || '';
		isEditingAlt = true;
		altSuggestion = null;
		lastAltGeneration = null;
		altUndoValue = null;
		// The field only exists after the state change, so wait for the DOM before
		// moving focus — otherwise focus stayed on <body> (retest m8).
		await tick();
		altInputEl?.focus();
		if (editAlt) altInputEl?.select();
	}

	function altBackendLabel(backend: AltTextResult['backend']): string {
		return backend === 'ollama'
			? mediagallery_alt_backend_server()
			: mediagallery_alt_backend_on_device();
	}

	const altGenerationSummary = $derived(
		lastAltGeneration
			? mediagallery_alt_source({
					backend: altBackendLabel(lastAltGeneration.backend),
					confidence: Math.round(lastAltGeneration.confidence * 100)
				})
			: ''
	);

	/**
	 * Commit a generated value into the editor. The existing 300 ms debounce is the
	 * only save path — generation never issues its own PATCH.
	 */
	function applyGeneratedAlt(result: AltTextResult) {
		altUndoValue = editAlt;
		editAlt = result.altText;
		lastAltGeneration = result;
		altSuggestion = null;
		altSaveStatus = 'saving';
		debouncedSaveAlt();
	}

	function handleUseAltSuggestion() {
		if (!altSuggestion) return;
		applyGeneratedAlt(altSuggestion);
	}

	function handleKeepCurrentAlt() {
		altSuggestion = null;
	}

	function undoGeneratedAlt() {
		if (altUndoValue === null) return;
		editAlt = altUndoValue;
		altUndoValue = null;
		lastAltGeneration = null;
		altSaveStatus = 'saving';
		debouncedSaveAlt();
	}

	/**
	 * Fetch the asset bytes and run the on-device model (server Ollama fallback).
	 * `credentials: 'same-origin'` keeps cookies off a CDN/media-server URL, and the
	 * 300 ms debounce persists whatever lands in `editAlt` afterwards.
	 */
	async function handleGenerateAltText() {
		if (isGeneratingAlt || !canGenerateAltText || !file?._id) return;

		const url = mediaUrl(file);
		if (!url) {
			toast.error(mediagallery_alt_image_load_failed());
			return;
		}

		isGeneratingAlt = true;
		altSuggestion = null;
		try {
			const response = await fetch(url, {
				credentials: 'same-origin',
				headers: { Accept: 'image/*' }
			});
			if (!response.ok) {
				throw new Error(`Media fetch failed (${response.status})`);
			}
			const imageData = await response.arrayBuffer();
			if (imageData.byteLength === 0) {
				throw new Error('Empty image payload');
			}
			const mimeType =
				(typeof file.mimeType === 'string' && file.mimeType) ||
				response.headers.get('content-type')?.split(';')[0]?.trim() ||
				'image/jpeg';

			// Lazy boundary: the AI client (worker bootstrap + Ollama fallback) is only
			// needed once the author asks for a suggestion. Importing it statically put
			// the whole module in the static client graph of every page that mounts the
			// media modal (~17 KB raw source); the click pays one chunk fetch instead.
			const { ai } = await import('@src/services/ai-client');
			const result = await ai.generateAltText(imageData, mimeType, file.filename);
			const altText = result.altText?.trim() ?? '';
			if (result.backend === 'failed' || !altText) {
				throw new Error(mediagallery_alt_no_result());
			}

			const generated = { ...result, altText };
			lastAltGeneration = generated;
			if (!editAlt.trim()) {
				applyGeneratedAlt(generated);
			} else if (altText !== editAlt.trim()) {
				// Existing copy is authored content — require an explicit replace.
				altSuggestion = generated;
			}
		} catch (err) {
			logger.warn('[media-details] alt-text generation failed', err);
			toast.error(mediagallery_alt_generate_failed());
		} finally {
			isGeneratingAlt = false;
		}
	}

	async function startEditCaption() {
		editCaption = file.metadata?.caption || '';
		isEditingCaption = true;
		// The input only exists after the state change, so wait for the DOM before
		// moving focus — otherwise focus stayed on <body> and the author had to
		// click the field a second time (retest m8 parity with alt text).
		await tick();
		captionInputEl?.focus();
		if (editCaption) captionInputEl?.select();
	}

	// ── Info Tab logic ──────────────────────────────────────────────────────────
	async function handleAddTag(e: KeyboardEvent | MouseEvent) {
		if (e instanceof KeyboardEvent && e.key !== 'Enter') return;
		if (!newTagInput.trim() || !file?._id) return;

		isSavingTags = true;
		try {
			const currentTags = file.metadata?.tags || [];
			if (currentTags.includes(newTagInput.trim())) {
				toast.error('Tag already exists');
				return;
			}

			const updatedMetadata = {
				...file.metadata,
				tags: [...currentTags, newTagInput.trim()]
			};

			const response = await fetch(`/api/media/${file._id}`, {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ metadata: updatedMetadata })
			});

			const body = await response.json();
			if (response.ok && body.success) {
				file = { ...file, metadata: updatedMetadata };
				onUpdate(file);
				newTagInput = '';
				await refreshAll();
				toast.success('Tag added successfully');
			} else {
				toast.error(body?.message || 'Failed to add tag');
			}
		} catch (err) {
			toast.error('An error occurred while adding tag');
		} finally {
			isSavingTags = false;
		}
	}

	async function handleRemoveTag(tagToRemove: string) {
		if (!file?._id) return;

		try {
			const currentTags = file.metadata?.tags || [];
			const updatedMetadata = {
				...file.metadata,
				tags: currentTags.filter((t: string) => t !== tagToRemove)
			};

			const response = await fetch(`/api/media/${file._id}`, {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ metadata: updatedMetadata })
			});

			const body = await response.json();
			if (response.ok && body.success) {
				file = { ...file, metadata: updatedMetadata };
				onUpdate(file);
				await refreshAll();
				toast.success('Tag removed');
			} else {
				toast.error(body?.message || 'Failed to remove tag');
			}
		} catch (err) {
			toast.error('An error occurred while removing tag');
		}
	}

	// ── Versioning Tab logic ───────────────────────────────────────────────────
	function triggerFileInput() {
		fileInputEl?.click();
	}

	async function handleVersionUpload(e: Event) {
		const input = e.target as HTMLInputElement;
		if (!input.files?.length || !file?._id) return;

		isUploadingVersion = true;
		const formData = new FormData();
		formData.append('file', input.files[0]);

		try {
			const response = await fetch(`/api/media/version/${file._id}`, {
				method: 'POST',
				// Token-only header: setting Content-Type here would break the multipart boundary
				headers: { 'X-CSRF-Token': clientJsonHeaders()['X-CSRF-Token'] || '' },
				body: formData
			});

			if (response.ok) {
				const body = await response.json();
				if (body.success) {
					file = body.data;
					onUpdate(file);
					toast.success('New version uploaded successfully');
				}
			} else {
				const err = await response.json().catch(() => ({}));
				toast.error(err.message || 'Failed to upload version');
			}
		} catch (err) {
			toast.error('An error occurred during version upload');
		} finally {
			isUploadingVersion = false;
			input.value = ''; // reset file input
		}
	}

	async function handleCompareVersions() {
		if (!file?._id || !compareFrom || !compareTo) {
			toast.warning('Select two versions to compare');
			return;
		}
		if (compareFrom === compareTo) {
			toast.warning('Select two different versions');
			return;
		}

		isComparingVersions = true;
		compareResult = null;
		try {
			const response = await fetch(
				`/api/media/version/${file._id}/compare?from=${compareFrom}&to=${compareTo}`
			);
			if (response.ok) {
				const body = await response.json();
				if (body.success) {
					compareResult = body.data;
				}
			} else {
				const err = await response.json().catch(() => ({}));
				toast.error(err.message || 'Failed to compare versions');
			}
		} catch {
			toast.error('An error occurred while comparing versions');
		} finally {
			isComparingVersions = false;
		}
	}

	async function handleRestoreVersion(versionNumber: number) {
		if (!file?._id) return;

		isRestoringVersion = true;
		try {
			const response = await fetch(`/api/media/version/${file._id}/restore`, {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ versionNumber })
			});

			if (response.ok) {
				const body = await response.json();
				if (body.success) {
					file = body.data;
					onUpdate(file);
					toast.success(`Successfully restored version #${versionNumber}`);
				}
			} else {
				const err = await response.json().catch(() => ({}));
				toast.error(err.message || 'Failed to restore version');
			}
		} catch (err) {
			toast.error('An error occurred during version restore');
		} finally {
			isRestoringVersion = false;
		}
	}

	// ── References Tab logic ───────────────────────────────────────────────────
	async function scanReferences() {
		if (!file?._id) return;

		isScanningRefs = true;
		try {
			const response = await fetch(`/api/media/references/${file._id}`);
			if (response.ok) {
				const body = await response.json();
				if (body.success) {
					references = body.data || [];
				}
			} else {
				toast.error('Failed to load references scan');
			}
		} catch {
			references = [];
			toast.error('An error occurred scanning references');
		} finally {
			isScanningRefs = false;
		}
	}

	// ── Share Tab logic ────────────────────────────────────────────────────────
	async function handleGenerateShareLink() {
		if (!file?._id) return;

		isCreatingShare = true;
		try {
			const response = await fetch(`/api/media/share/${file._id}`, {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({
					expiryHours: expiryHours,
					password: sharePassword.trim() || undefined
				})
			});

			if (response.ok) {
				const body = await response.json();
				if (body.success) {
					// reload the media file to get updated share lists
					const reloadRes = await fetch(`/api/media/${file._id}`);
					const reloadBody = await reloadRes.json();
					if (reloadBody.success) {
						file = reloadBody.data;
						onUpdate(file);
					}
					sharePassword = '';
					toast.success('Public share link generated!');
				}
			} else {
				toast.error('Failed to generate share link');
			}
		} catch (err) {
			toast.error('An error occurred generating share link');
		} finally {
			isCreatingShare = false;
		}
	}

	async function handleRevokeShareLink(token: string) {
		if (!file?._id) return;

		try {
			const response = await fetch(`/api/media/share/${file._id}/${token}`, {
				method: 'DELETE',
				headers: clientJsonHeaders()
			});

			if (response.ok) {
				const body = await response.json();
				if (body.success) {
					file.metadata.sharedLinks = file.metadata.sharedLinks.filter(
						(l: { token?: string }) => l.token !== token
					);
					onUpdate(file);
					toast.success('Share link revoked');
				}
			} else {
				toast.error('Failed to revoke share link');
			}
		} catch (err) {
			toast.error('An error occurred revoking share link');
		}
	}

	function copyToClipboard(text: string) {
		navigator.clipboard.writeText(text).then(
			() => toast.success('Copied to clipboard!'),
			() => toast.error('Failed to copy link')
		);
	}

	function getShareLinkUrl(token: string) {
		if (typeof window === 'undefined') return '';
		return `${window.location.origin}/share/${token}?id=${file._id}`;
	}

	function isExpired(expiry: string | null | undefined = undefined) {
		if (!expiry) return false;
		return new Date() > new Date(expiry);
	}

	const tabs = $derived([
		{ id: 'info' as const, label: 'Info & Tags', shortLabel: 'Info' },
		{
			id: 'versions' as const,
			label: `Versions (${file.versions?.length || 0})`,
			shortLabel: `Ver. (${file.versions?.length || 0})`
		},
		{ id: 'references' as const, label: 'Usage', shortLabel: 'Usage' },
		{
			id: 'share' as const,
			label: `Share (${file.metadata?.sharedLinks?.length || 0})`,
			shortLabel: `Share (${file.metadata?.sharedLinks?.length || 0})`
		}
	]);
</script>

<div
	class="media-details-modal flex w-full min-w-0 max-w-none flex-col gap-0 overflow-hidden text-surface-900 max-md:px-4 max-md:pb-4 md:h-full md:gap-4 lg:max-h-[min(85dvh,44rem)] lg:flex-row lg:gap-6 dark:text-surface-100"
	data-testid="media-details-modal"
>
	<!-- Mobile header: filename + close (sticky, full-bleed background) -->
	<div
		class="sticky top-0 z-10 -mx-4 flex shrink-0 items-center justify-between gap-3 border-b border-(--admin-border-default) bg-(--admin-bg-overlay) px-4 py-3 md:hidden"
	>
		<div class="min-w-0 flex-1">
			<h2
				dir="auto"
				class="truncate text-base font-semibold text-surface-600 dark:text-surface-100"
				title={file.filename}
			>
				{file.filename}
			</h2>
			<p class="mt-0.5 truncate font-mono text-[10px] text-(--admin-text-muted)">
				{file._id}
			</p>
		</div>
		<Button
			variant="ghost"
			onclick={close}
			aria-label="Close modal"
			class="h-9 w-9 min-w-9 shrink-0 p-0!"
		>
			<iconify-icon icon="mdi:close" width="18"></iconify-icon>
		</Button>
	</div>

	<!-- Asset preview -->
	<div
		class="flex min-h-0 shrink-0 flex-col items-stretch justify-center border-(--admin-border-default) bg-(--admin-bg-page) max-md:-mx-4 max-md:border-b max-md:px-4 max-md:py-4 md:items-center md:rounded md:border md:p-4 lg:min-h-72 lg:w-[min(100%,20rem)] lg:flex-1"
	>
		{#if file.type === 'image'}
			<div
				class="media-checkerboard flex max-h-[min(30dvh,11rem)] w-full flex-1 items-center justify-center overflow-hidden rounded sm:max-h-[min(38dvh,20rem)] lg:max-h-[min(32dvh,18rem)]"
				style:background-color={file.metadata?.dominantColor || undefined}
			>
				{#if previewUnavailable}
					<div
						class="flex h-full min-h-40 w-full flex-col items-center justify-center gap-2 px-4 text-center"
						data-testid="media-preview-unavailable"
					>
						<iconify-icon
							icon="mdi:image-off-outline"
							width="40"
							class="text-(--admin-text-muted)"
						></iconify-icon>
						<p class="text-sm font-semibold text-surface-600 dark:text-surface-100">
							Preview unavailable
						</p>
						<p class="max-w-xs text-xs text-(--admin-text-muted)">
							The stored file for this asset could not be loaded. Re-upload it from the Versions
							tab.
						</p>
						{#if canWriteMedia}
							<Button
								variant="surface"
								size="sm"
								class="mt-1 h-8"
								onclick={() => (activeTab = 'versions')}
							>
								Upload new version
							</Button>
						{/if}
					</div>
				{:else}
					<Image
						asset={previewAsset}
						preset="hero"
						sizes="(min-width: 1024px) 20rem, (min-width: 640px) 28rem, 100vw"
						priority
						alt={file.filename || 'Media preview'}
						class="max-h-full max-w-full object-contain"
						style={`object-position: ${previewObjectPosition}`}
						crossorigin="anonymous"
						onerror={() => (failedPreviewKey = previewKey)}
					/>
				{/if}
			</div>
		{:else if file.type === 'video'}
			<!-- Playback prefers the adaptive HLS derivative; the original is the fallback
				 for assets that were never transcoded (a `<video src>` must be the media
				 file itself, a poster/thumbnail derivative would break playback). -->
			{#if hlsMaster}
				<svelte:boundary>
					{const mod = await loadHlsVideoPlayer()}
					<mod.default
						src={hlsMaster}
						poster={videoPoster}
						label={`Preview ${file.filename}`}
						class="max-h-[min(30dvh,11rem)] w-full max-w-full rounded bg-surface-900 sm:max-h-[min(38dvh,20rem)] lg:max-h-[min(32dvh,18rem)]"
					/>
				</svelte:boundary>
			{:else}
				<!-- svelte-ignore a11y_media_has_caption — CMS assets carry no authored subtitle track; captions ship inside the source file when present. -->
				<video
					src={mediaUrl(file)}
					poster={videoPoster}
					controls
					playsinline
					preload="metadata"
					aria-label={`Preview ${file.filename}`}
					data-testid="media-video-player"
					data-mode="direct"
					class="max-h-[min(30dvh,11rem)] w-full max-w-full rounded bg-surface-900 sm:max-h-[min(38dvh,20rem)] lg:max-h-[min(32dvh,18rem)]"
				></video>
			{/if}
		{:else if file.type === 'audio'}
			<div class="flex w-full max-w-sm flex-col items-center gap-4 py-4">
				<div
					class="rounded-full border border-surface-500/30 bg-surface-500/10 p-5 text-primary-500 dark:border-surface-500/40 dark:bg-surface-800"
				>
					<iconify-icon icon="mdi:music-note" width="40"></iconify-icon>
				</div>
				<audio src={mediaUrl(file)} controls class="w-full"></audio>
			</div>
		{:else if documentPreview}
			<svelte:boundary>
				{const mod = await loadDocumentPreview()}
				<mod.default {...documentPreview} />
			</svelte:boundary>
		{/if}

		<div class="mt-3 flex w-full flex-col items-stretch gap-2 sm:mt-4 sm:items-center">
			<!-- Byte-exact original on purpose: "Download Original" hands the user the real file,
			     never a derivative. Do not switch this to `mediaDisplayUrl()`. -->
			<Button
				variant="surface"
				size="sm"
				href={mediaUrl(file)}
				download={file.filename}
				target="_blank"
				rel="noopener noreferrer"
				class="h-9 w-full gap-1.5 sm:w-auto"
			>
				<iconify-icon icon="mdi:download-outline" width="16"></iconify-icon>
				<span>Download Original</span>
			</Button>

			{#if file.type === 'video'}
				<Button
					variant="tertiary"
					size="sm"
					class="h-9 w-full gap-1.5 sm:w-auto"
					onpointerenter={() => void loadTranscodeModal()}
					onclick={() => (showTranscode = true)}
					data-testid="media-transcode-open"
				>
					<iconify-icon icon="mdi:video-settings" width="16"></iconify-icon>
					<span>Transcode</span>
				</Button>
			{/if}

			{#if onEdit || onDelete}
				<div
					class="flex w-full gap-1.5 md:hidden"
					data-testid="media-details-mobile-actions"
					role="toolbar"
					aria-label="Asset actions"
				>
					{#if onEdit && file.type === 'image'}
						<Button
							variant="surface"
							size="sm"
							class="h-9 min-w-0 flex-1 gap-1.5"
							onclick={() => onEdit?.(file)}
							aria-label="Edit {file.filename}"
						>
							<iconify-icon icon="mdi:pencil" width="16"></iconify-icon>
							<span>Edit</span>
						</Button>
					{/if}
					<Button
						variant="surface"
						size="sm"
						class="h-9 min-w-0 flex-1 gap-1.5"
						onclick={() => (activeTab = 'info')}
						aria-label="Manage tags for {file.filename}"
					>
						<iconify-icon icon="mdi:tag-outline" width="16"></iconify-icon>
						<span>Tags</span>
					</Button>
					{#if onDelete}
						<Button
							variant="ghost"
							size="sm"
							class="h-9 min-w-0 flex-1 gap-1.5 text-error-600 hover:bg-error-500/10 dark:text-error-400"
							onclick={() => onDelete?.(file)}
							aria-label="Delete {file.filename}"
						>
							<iconify-icon icon="mdi:trash-can-outline" width="16"></iconify-icon>
							<span>Delete</span>
						</Button>
					{/if}
				</div>
			{/if}
		</div>
	</div>

	<!-- Details panel -->
	<div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden max-md:pt-3">
		<div
			class="mb-3 hidden shrink-0 items-start justify-between gap-3 border-b border-surface-500/30 pb-3 md:flex dark:border-surface-500/40"
		>
			<div class="min-w-0 flex-1">
				<h2
					dir="auto"
					class="truncate text-base font-semibold text-surface-600 sm:text-lg dark:text-surface-100"
					title={file.filename}
				>
					{file.filename}
				</h2>
				<p class="mt-1 truncate font-mono text-[10px] text-(--admin-text-muted) sm:text-[11px]">
					{file._id}
				</p>
			</div>
			<Button
				variant="ghost"
				onclick={close}
				aria-label="Close modal"
				class="h-9 w-9 min-w-9 shrink-0 p-0!"
			>
				<iconify-icon icon="mdi:close" width="18"></iconify-icon>
			</Button>
		</div>

		<Tabs {tabs} bind:activeTab variant="underline" ariaLabel="Media details sections" />

		<div class="min-h-0 flex-1 overflow-y-auto pe-0 sm:pe-1">
			{#if activeTab === 'info'}
				<div in:fade={{ duration: 150 }} class="flex flex-col gap-4">
					<!-- Editable Asset Fields -->
					<div
						class="rounded border border-surface-500/30 bg-surface-500/10 p-3 dark:border-surface-500/40 dark:bg-surface-900/60"
					>
						<dl class="space-y-3">
							<!-- Asset Name -->
							<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
								<dt class="pt-1.5 text-xs font-medium text-(--admin-text-muted)">Name</dt>
								<dd class="min-w-0">
									{#if isEditingName}
										<div class="flex items-center gap-1.5">
											<Input
												type="text"
												bind:value={editName}
												class="flex-1"
												oninput={() => {
													nameSaveStatus = 'saving';
													debouncedSaveName();
												}}
												onkeydown={(e) => {
													if (e.key === 'Escape') {
														debouncedSaveName.cancel();
														isEditingName = false;
													}
												}}
											/>
											{#if nameSaveStatus === 'saving'}
												<iconify-icon
													icon="mdi:loading"
													class="animate-spin text-(--admin-text-muted)"
													width="14"
												></iconify-icon>
											{:else if nameSaveStatus === 'saved'}
												<iconify-icon
													icon="mdi:check"
													width="14"
													class="text-success-500"
												></iconify-icon>
											{/if}
										</div>
									{:else}
										<Button
											variant="ghost"
											dir="auto"
											class="w-full cursor-pointer text-start text-sm text-surface-600 hover:text-tertiary-600 dark:text-surface-100 dark:hover:text-primary-400"
											onclick={startEditName}
											aria-label="Edit asset name"
										>
											{file.metadata?.name || file.filename || 'Untitled'}
										</Button>
									{/if}
								</dd>
							</div>

							<!-- Alt Text (images only) -->
							{#if file.type === 'image'}
								<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
									<dt class="pt-1.5 text-xs font-medium text-(--admin-text-muted)">Alt Text</dt>
									<dd class="min-w-0">
										{#if isEditingAlt}
											<div class="flex items-center gap-1.5">
												<Input
													type="text"
													bind:value={editAlt}
													bind:inputRef={altInputEl}
													aria-label="Alt text"
													class="flex-1"
													oninput={() => {
														// Manual edits invalidate the AI provenance and its undo snapshot.
														if (lastAltGeneration && editAlt !== lastAltGeneration.altText) {
															lastAltGeneration = null;
															altUndoValue = null;
														}
														altSaveStatus = 'saving';
														debouncedSaveAlt();
													}}
													onkeydown={(e) => {
														if (e.key === 'Escape') {
															debouncedSaveAlt.cancel();
															isEditingAlt = false;
														}
													}}
												/>
												{#if altSaveStatus === 'saving'}
													<iconify-icon
														icon="mdi:loading"
														class="animate-spin text-(--admin-text-muted)"
														width="14"
													></iconify-icon>
												{:else if altSaveStatus === 'saved'}
													<iconify-icon
														icon="mdi:check"
														width="14"
														class="text-success-500"
													></iconify-icon>
												{/if}
												{#if canGenerateAltText}
													<Tooltip title={mediagallery_alt_generate_hint()} triggerClass="shrink-0">
														<Button
															variant="surface"
															size="sm"
															class="h-10 w-10 min-w-10 shrink-0 p-0!"
															onclick={handleGenerateAltText}
															disabled={isGeneratingAlt}
															aria-busy={isGeneratingAlt}
															aria-label={
																isGeneratingAlt
																	? mediagallery_alt_generating()
																	: mediagallery_alt_generate()
															}
															data-testid="media-alt-generate"
														>
															{#if isGeneratingAlt}
																<iconify-icon
																	icon="mdi:loading"
																	class="animate-spin motion-reduce:animate-none"
																	width="18"
																></iconify-icon>
															{:else}
																<iconify-icon icon="mdi:creation" width="18"></iconify-icon>
															{/if}
														</Button>
													</Tooltip>
												{/if}
											</div>
											{#if altSuggestion}
												<div
													class="mt-2 rounded border border-primary-500/30 bg-primary-500/10 p-2"
													data-testid="media-alt-suggestion"
												>
													<p class="text-xs text-surface-600 dark:text-surface-100">
														<span class="font-semibold">{mediagallery_alt_suggestion()}</span>
														<span class="ms-1">{altSuggestion.altText}</span>
													</p>
													<div class="mt-2 flex flex-wrap gap-2">
														<Button
															variant="tertiary"
															size="sm"
															class="h-10 px-3"
															onclick={handleUseAltSuggestion}
															data-testid="media-alt-apply-suggestion"
														>
															{mediagallery_alt_use_suggestion()}
														</Button>
														<Button
															variant="ghost"
															size="sm"
															class="h-10 px-3"
															onclick={handleKeepCurrentAlt}
															data-testid="media-alt-keep-suggestion"
														>
															{mediagallery_alt_keep_current()}
														</Button>
													</div>
												</div>
											{:else if lastAltGeneration}
												<div class="mt-1.5 flex flex-wrap items-center gap-2">
													<Badge
														variant="surface"
														preset="tonal"
														size="sm"
														class="gap-1"
														title={altGenerationSummary}
														data-testid="media-alt-ai-source"
													>
														<iconify-icon icon="mdi:creation" width="12"></iconify-icon>
														{altBackendLabel(lastAltGeneration.backend)} ·
														{Math.round(lastAltGeneration.confidence * 100)}%
													</Badge>
													{#if altUndoValue !== null}
														<Button
															variant="ghost"
															size="sm"
															class="h-10 gap-1 px-2"
															onclick={undoGeneratedAlt}
															aria-label={mediagallery_alt_undo_aria()}
															data-testid="media-alt-undo"
														>
															<iconify-icon icon="mdi:undo" width="14"></iconify-icon>
															<span>{mediagallery_alt_undo()}</span>
														</Button>
													{/if}
												</div>
											{/if}
										{:else}
											<Button
												variant="ghost"
												dir="auto"
												class="w-full cursor-pointer text-start text-sm text-surface-600 hover:text-tertiary-600 dark:text-surface-100 dark:hover:text-primary-400"
												onclick={startEditAlt}
												aria-label="Edit alt text"
											>
												{file.metadata?.alt || 'Add alt text…'}
											</Button>
										{/if}
									</dd>
								</div>
							{/if}

							<!-- Caption -->
							<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
								<dt class="pt-1.5 text-xs font-medium text-(--admin-text-muted)">Caption</dt>
								<dd class="min-w-0">
									{#if isEditingCaption}
										<div class="flex items-center gap-1.5">
											<Input
												type="text"
												bind:value={editCaption}
												bind:inputRef={captionInputEl}
												aria-label="Caption"
												class="flex-1"
												oninput={() => {
													captionSaveStatus = 'saving';
													debouncedSaveCaption();
												}}
												onkeydown={(e) => {
													if (e.key === 'Escape') {
														debouncedSaveCaption.cancel();
														isEditingCaption = false;
													}
												}}
											/>
											{#if captionSaveStatus === 'saving'}
												<iconify-icon
													icon="mdi:loading"
													class="animate-spin text-(--admin-text-muted)"
													width="14"
												></iconify-icon>
											{:else if captionSaveStatus === 'saved'}
												<iconify-icon
													icon="mdi:check"
													width="14"
													class="text-success-500"
												></iconify-icon>
											{/if}
										</div>
									{:else}
										<Button
											variant="ghost"
											dir="auto"
											class="w-full cursor-pointer text-start text-sm text-surface-600 hover:text-tertiary-600 dark:text-surface-100 dark:hover:text-primary-400"
											onclick={startEditCaption}
											aria-label="Edit caption"
										>
											{file.metadata?.caption || 'Add caption…'}
										</Button>
									{/if}
								</dd>
							</div>
						</dl>
					</div>

					<div
						class="rounded border border-surface-500/30 bg-surface-500/10 p-3 font-mono text-xs dark:border-surface-500/40 dark:bg-surface-900/60"
					>
						<dl class="space-y-2.5">
							<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
								<dt class="text-(--admin-text-muted)">Mime-Type</dt>
								<dd class="min-w-0 text-end break-all text-surface-600 dark:text-surface-100">
									{file.mimeType}
								</dd>
							</div>
							<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
								<dt class="text-(--admin-text-muted)">File Size</dt>
								<dd class="min-w-0 text-end tabular-nums text-surface-600 dark:text-surface-100">
									{formatBytes(file.size)}
								</dd>
							</div>
							<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
								<dt class="text-(--admin-text-muted)">Processing</dt>
								<dd class="flex min-w-0 flex-col items-end gap-0.5">
									<Badge
										variant={
											processingStatus === 'failed'
												? 'error'
												: processingStatus === 'processing'
													? 'warning'
													: 'success'
										}
										preset="tonal"
										size="sm"
										class="gap-1"
									>
										{#if processingStatus === 'processing'}
											<iconify-icon
												icon="mdi:loading"
												class="animate-spin"
												width="12"
											></iconify-icon>
										{/if}
										{processingStatus}
									</Badge>
									{#if processingStatus === 'failed' && file.metadata?.processingError}
										<span class="text-[10px] text-error-600 dark:text-error-400">
											{file.metadata.processingError}
										</span>
									{/if}
								</dd>
							</div>
							{#if file.type === 'video'}
								<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
									<dt class="text-(--admin-text-muted)">Streaming</dt>
									<dd
										class="flex min-w-0 flex-col items-end gap-0.5"
										data-testid="media-hls-status"
									>
										<Badge
											variant={
												transcodeStatus === 'failed'
													? 'error'
													: transcodeStatus === 'processing' || !hlsMaster
														? 'surface'
														: 'success'
											}
											preset="tonal"
											size="sm"
											class="gap-1"
										>
											{transcodeStatus ?? (hlsMaster ? 'ready' : 'original')}
										</Badge>
										{#if hlsMaster}
											<span class="font-sans text-[10px] text-(--admin-text-muted)">
												{file.metadata.hls.variants?.length ?? 0} rendition{(file.metadata.hls
													.variants?.length ?? 0) === 1
													? ''
													: 's'}
											</span>
										{/if}
									</dd>
								</div>
							{/if}
							{#if file.width && file.height}
								<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
									<dt class="text-(--admin-text-muted)">Dimensions</dt>
									<dd class="min-w-0 text-end tabular-nums text-surface-600 dark:text-surface-100">
										{file.width} × {file.height} px
									</dd>
								</div>
							{/if}
							<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
								<dt class="text-(--admin-text-muted)">Folder</dt>
								<dd class="min-w-0 text-end break-all text-surface-600 dark:text-surface-100">
									{file.folder || media_root_title()}
								</dd>
							</div>
							<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
								<dt class="text-(--admin-text-muted)">Created</dt>
								<dd class="min-w-0 text-end text-surface-600 dark:text-surface-100">
									{formatDateTime(file.createdAt)}
								</dd>
							</div>
							<div class="grid grid-cols-[minmax(0,7.5rem)_1fr] items-start gap-x-3 gap-y-0.5">
								<dt class="text-(--admin-text-muted)">Updated</dt>
								<dd class="min-w-0 text-end text-surface-600 dark:text-surface-100">
									{formatDateTime(file.updatedAt)}
								</dd>
							</div>
						</dl>
					</div>

					<div>
						<h3 class="mb-2 text-sm font-semibold text-surface-600 dark:text-surface-100">
							Asset Tags
						</h3>

						<div class="mb-3 flex flex-wrap gap-1.5">
							{#each file.metadata?.tags || [] as tag (tag)}
								<Badge variant="surface" preset="tonal" size="sm" class="gap-1 pe-1">
									<span>{tag}</span>
									<Button
										variant="ghost"
										size="sm"
										class="rounded-full p-0.5"
										onclick={() => handleRemoveTag(tag)}
										aria-label="Remove tag {tag}"
									>
										<iconify-icon icon="mdi:close" width="12"></iconify-icon>
									</Button>
								</Badge>
							{:else}
								<span class="text-xs text-(--admin-text-muted)">No tags added yet.</span>
							{/each}
						</div>

						<div class="flex items-center gap-2">
							<Input
								type="text"
								bind:value={newTagInput}
								onkeydown={handleAddTag}
								placeholder="Add tag…"
								aria-label="Add tag"
								inputClass="h-9 text-sm"
								class="min-w-0 flex-1"
								disabled={isSavingTags}
							/>
							<Button
								variant="surface"
								size="sm"
								onclick={handleAddTag}
								disabled={isSavingTags || !newTagInput.trim()}
								aria-label="Add tag"
								class="h-9 shrink-0 px-3"
							>
								Add
							</Button>
						</div>
					</div>
				</div>
			{:else if activeTab === 'versions'}
				<div in:fade={{ duration: 150 }} class="flex flex-col gap-4">
					{#if canWriteMedia}
						<div
							class="flex flex-col items-center gap-3 rounded border border-surface-500/30 bg-surface-500/10 p-4 text-center dark:border-surface-500/40 dark:bg-surface-900/60"
						>
							<iconify-icon
								icon="mdi:cloud-upload-outline"
								width="28"
								class="text-(--admin-text-muted)"
							></iconify-icon>
							<div>
								<h4 class="text-sm font-semibold text-surface-600 dark:text-surface-100">
									Replace or Update File
								</h4>
								<p class="mt-1 text-xs text-(--admin-text-muted)">
									Upload a new file. The current name is preserved and the old version is stored in
									history.
								</p>
							</div>

							<input
								aria-label="Upload new version"
								type="file"
								bind:this={fileInputEl}
								onchange={handleVersionUpload}
								class="hidden"
							/>
							<Button
								variant="surface"
								size="sm"
								onclick={triggerFileInput}
								disabled={isUploadingVersion}
								aria-label="Upload new version"
								class="h-9 gap-1.5"
							>
								{#if isUploadingVersion}
									<iconify-icon icon="mdi:loading" class="animate-spin" width="16"></iconify-icon>
									<span>Uploading…</span>
								{:else}
									<iconify-icon icon="mdi:upload" width="16"></iconify-icon>
									<span>Upload New Version</span>
								{/if}
							</Button>
						</div>
					{/if}

					{#if (file.versions?.length || 0) >= 2}
						<div
							class="rounded border border-surface-500/30 bg-surface-500/10 p-4 dark:border-surface-500/40 dark:bg-surface-900/60"
						>
							<h3 class="mb-1 text-sm font-semibold text-surface-600 dark:text-surface-100">
								Compare Versions
							</h3>
							<p class="mb-3 text-xs text-(--admin-text-muted)">
								Diff two historical versions to inspect content, metadata, and size changes.
							</p>

							<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<Select
									bind:value={compareFrom}
									label="From"
									size="sm"
									placeholder="Select version…"
									options={versionOptions}
								/>
								<Select
									bind:value={compareTo}
									label="To"
									size="sm"
									placeholder="Select version…"
									options={versionOptions}
								/>
							</div>

							<Button
								variant="surface"
								size="sm"
								onclick={handleCompareVersions}
								disabled={isComparingVersions || !compareFrom || !compareTo}
								aria-label="Compare selected versions"
								class="mt-3 h-9 gap-1.5"
							>
								{#if isComparingVersions}
									<iconify-icon icon="mdi:loading" class="animate-spin" width="16"></iconify-icon>
									<span>Comparing…</span>
								{:else}
									<iconify-icon icon="mdi:file-compare" width="16"></iconify-icon>
									<span>Compare</span>
								{/if}
							</Button>

							{#if compareResult}
								<div
									class="mt-4 rounded border border-(--admin-border-default) bg-(--admin-bg-card) p-3"
								>
									<div class="mb-3 flex flex-wrap gap-2">
										<Badge variant={compareResult.contentChanged ? 'warning' : 'success'} size="sm">
											{compareResult.contentChanged ? 'Content changed' : 'Content identical'}
										</Badge>
										<Badge
											variant={compareResult.metadataChanged ? 'warning' : 'surface'}
											size="sm"
										>
											{compareResult.metadataChanged ? 'Metadata changed' : 'Metadata unchanged'}
										</Badge>
										<Badge variant="surface" size="sm">
											Size delta: {compareResult.sizeDifference >= 0 ? '+' : ''}{formatBytes(
												Math.abs(compareResult.sizeDifference)
											)}
										</Badge>
									</div>

									{#if compareResult.changes.length > 0}
										<div class="flex flex-col gap-2">
											{#each compareResult.changes as change (change.field + change.type)}
												<div
													class="rounded border border-surface-500/30 px-3 py-2 text-xs dark:border-surface-500/40"
												>
													<p class="font-semibold text-surface-600 dark:text-surface-100">
														{change.field}
														<span class="ms-1 font-normal text-(--admin-text-muted)">
															({change.type})
														</span>
													</p>
													{#if change.oldValue !== undefined || change.newValue !== undefined}
														<p class="mt-1 font-mono text-[11px] text-(--admin-text-muted)">
															{#if change.oldValue !== undefined}
																<span class="text-error-600 line-through dark:text-error-400">
																	{String(change.oldValue)}
																</span>
															{/if}
															{#if change.oldValue !== undefined && change.newValue !== undefined}
																<span class="mx-1">→</span>
															{/if}
															{#if change.newValue !== undefined}
																<span class="text-success-600 dark:text-success-400">
																	{String(change.newValue)}
																</span>
															{/if}
														</p>
													{/if}
												</div>
											{/each}
										</div>
									{:else}
										<p class="text-xs text-(--admin-text-muted)">
											No field-level differences detected.
										</p>
									{/if}
								</div>
							{/if}
						</div>
					{/if}

					<div>
						<h3 class="mb-2 text-sm font-semibold text-surface-600 dark:text-surface-100">
							Version History
						</h3>
						<div class="flex flex-col gap-2">
							<div
								class="flex flex-col gap-3 rounded border border-primary-500/20 bg-primary-500/10 p-3 sm:flex-row sm:items-center sm:justify-between"
							>
								<div class="flex min-w-0 items-center gap-3">
									<Badge variant="primary" size="sm">Active</Badge>
									<div class="min-w-0">
										<p
											class="truncate text-xs font-semibold text-surface-600 dark:text-surface-100"
										>
											{file.filename}
										</p>
										<p class="mt-0.5 font-mono text-[11px] text-(--admin-text-muted)">
											Current · {formatBytes(file.size)} · {formatDateTime(file.updatedAt)}
										</p>
									</div>
								</div>
							</div>

							{#each file.versions || [] as ver (ver.version)}
								<div
									class="flex flex-col gap-3 rounded border border-surface-500/30 bg-surface-500/10 p-3 sm:flex-row sm:items-center sm:justify-between dark:border-surface-500/40 dark:bg-surface-900/60"
								>
									<div class="flex min-w-0 items-center gap-3">
										<Badge variant="surface" size="sm">v{ver.version}</Badge>
										<div class="min-w-0">
											<p
												dir="auto"
												class="truncate text-xs font-semibold text-surface-600 dark:text-surface-100"
												title={ver.filename}
											>
												{ver.filename}
											</p>
											<p class="mt-0.5 font-mono text-[11px] text-(--admin-text-muted)">
												{formatBytes(ver.size)} · {formatDateTime(ver.createdAt)}
												{#if ver.createdBy}
													· {ver.createdBy}
												{/if}
											</p>
										</div>
									</div>

									<div class="flex shrink-0 gap-2 self-end sm:self-auto">
										<!-- Version downloads are archival: pass the stored original through `mediaUrl()`. -->
										<Button
											variant="ghost"
											size="sm"
											href={mediaUrl({ url: ver.path } as unknown as MediaItem)}
											download={ver.filename}
											title="Download version"
											aria-label="Download version"
											class="h-8 w-8 min-w-8 p-0!"
										>
											<iconify-icon icon="mdi:download-outline" width="14"></iconify-icon>
										</Button>
										<Button
											variant="surface"
											size="sm"
											onclick={() => handleRestoreVersion(ver.version)}
											disabled={isRestoringVersion}
											aria-label="Restore version"
											class="h-8 px-3"
										>
											Restore
										</Button>
									</div>
								</div>
							{/each}
						</div>
					</div>
				</div>
			{:else if activeTab === 'references'}
				<div in:fade={{ duration: 150 }} class="flex flex-col gap-4">
					{#if isScanningRefs}
						<div class="flex flex-col items-center justify-center gap-3 p-8">
							<iconify-icon
								icon="mdi:loading"
								class="animate-spin text-primary-500"
								width="28"
							></iconify-icon>
							<span class="text-xs text-(--admin-text-muted)">
								Scanning collections for usage references…
							</span>
						</div>
					{:else}
						<div>
							<h3 class="mb-1 text-sm font-semibold text-surface-600 dark:text-surface-100">
								Usage Scanner
							</h3>
							<p class="mb-4 text-xs text-(--admin-text-muted)">
								Lists all content entries where this media asset is referenced.
							</p>

							<div class="flex flex-col gap-2">
								<!-- One entry can reference the asset from several fields; keying on
								     entryId alone threw a duplicate-key error and left the tab stuck. -->
								{#each
									references as ref, index (`${ref.collectionId ?? ref.collectionName ?? ref.collection ?? ''}:${ref.entryId}:${ref.fieldPath ?? ref.fieldName ?? ref.field ?? ''}:${index}`)
								}
									<div
										class="flex flex-col gap-3 rounded border border-surface-500/30 bg-surface-500/10 p-3 sm:flex-row sm:items-center sm:justify-between dark:border-surface-500/40 dark:bg-surface-900/60"
									>
										<div class="min-w-0">
											<span
												class="text-[10px] font-semibold uppercase tracking-wide text-tertiary-600 dark:text-primary-400"
											>
												{ref.collection ?? ref.collectionName ?? ref.collectionId}
											</span>
											<p class="mt-0.5 text-xs font-medium text-surface-600 dark:text-surface-100">
												Field:
												<span class="font-mono">
													{ref.fieldPath ?? ref.fieldName ?? ref.field}
												</span>
											</p>
											<p class="mt-0.5 font-mono text-[11px] text-(--admin-text-muted)">
												Entry ID: {ref.entryId}
											</p>
										</div>

										<Button
											variant="surface"
											size="sm"
											href="/content/{ref.collection ??
											ref.collectionName ??
											ref.collectionId}/{ref.entryId}"
											class="h-8 shrink-0 self-end px-3 sm:self-auto"
										>
											Go to Entry
										</Button>
									</div>
								{:else}
									<div
										class="rounded border border-dashed border-surface-500/30 p-4 dark:border-surface-500/40 sm:p-6 sm:text-center"
									>
										<iconify-icon
											icon="mdi:link-variant-off"
											width="28"
											class="mb-2 text-(--admin-text-muted)"
										></iconify-icon>
										<p class="text-xs text-(--admin-text-muted)">
											This asset is not referenced in any collections.
										</p>
									</div>
								{/each}
							</div>
						</div>
					{/if}
				</div>
			{:else if activeTab === 'share'}
				<div in:fade={{ duration: 150 }} class="flex flex-col gap-4">
					<div
						class="flex flex-col gap-3 rounded border border-surface-500/30 bg-surface-500/10 p-4 dark:border-surface-500/40 dark:bg-surface-900/60"
					>
						<h4 class="text-sm font-semibold text-surface-600 dark:text-surface-100">
							Create Expiring Public Link
						</h4>

						<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
							<Select
								bind:value={expiryHoursValue}
								onchange={handleExpiryChange}
								label="Expiration"
								placeholder="Select expiration…"
								options={[
									{ value: '1', label: '1 Hour' },
									{ value: '24', label: '24 Hours (1 Day)' },
									{ value: '168', label: '168 Hours (7 Days)' },
									{ value: 'never', label: 'Never Expires' }
								]}
							/>
							<Input
								type="password"
								autocomplete="new-password"
								bind:value={sharePassword}
								label="Password (optional)"
								inputClass="h-10 text-sm"
								placeholder="Set password…"
								aria-label="Share password"
							/>
						</div>

						<Button
							variant="surface"
							size="sm"
							onclick={handleGenerateShareLink}
							disabled={isCreatingShare}
							aria-label="Generate sharing link"
							class="h-9 w-full gap-1.5"
						>
							{#if isCreatingShare}
								<iconify-icon icon="mdi:loading" class="animate-spin" width="16"></iconify-icon>
								<span>Generating…</span>
							{:else}
								<iconify-icon icon="mdi:link-variant" width="16"></iconify-icon>
								<span>Generate Sharing Link</span>
							{/if}
						</Button>
					</div>

					<div>
						<h3 class="mb-2 text-sm font-semibold text-surface-600 dark:text-surface-100">
							Active Sharing Links
						</h3>
						<div class="flex flex-col gap-2">
							{#each file.metadata?.sharedLinks || [] as link (link.url || link)}
								{const expired = $derived(isExpired(link.expiry))}
								<div
									class="flex flex-col gap-2 rounded border border-surface-500/30 bg-surface-500/10 p-3 dark:border-surface-500/40 dark:bg-surface-900/60"
								>
									<div class="flex flex-wrap items-center justify-between gap-2">
										<div class="flex items-center gap-2">
											<span
												class="h-2 w-2 rounded-full {expired ? 'bg-error-500' : 'bg-success-500'}"
											></span>
											<span class="font-mono text-[10px] uppercase text-(--admin-text-muted)">
												{expired ? 'Expired' : 'Active'}
											</span>
											{#if link.passwordHash}
												<iconify-icon
													icon="mdi:lock"
													width="14"
													class="text-warning-500"
													title="Password protected"
												></iconify-icon>
											{/if}
										</div>
										<span class="font-mono text-[10px] text-(--admin-text-muted)">
											Downloads: {link.downloadCount || 0}
										</span>
									</div>

									<div class="flex flex-col gap-2 sm:flex-row sm:items-end">
										<Input
											type="text"
											value={getShareLinkUrl(link.token)}
											readonly
											label="Share URL"
											inputClass="h-9 text-[11px] font-mono"
											aria-label="Share link URL"
											class="min-w-0 flex-1"
										/>
										<div class="flex shrink-0 gap-2 self-stretch sm:self-auto">
											<Button
												variant="surface"
												size="sm"
												onclick={() => copyToClipboard(getShareLinkUrl(link.token))}
												title="Copy share link"
												aria-label="Copy share link"
												class="h-9 flex-1 px-3 sm:flex-none"
											>
												Copy
											</Button>
											<Button
												variant="error"
												size="sm"
												onclick={() => handleRevokeShareLink(link.token)}
												title="Revoke share link"
												aria-label="Revoke share link"
												class="h-9 flex-1 px-3 sm:flex-none"
											>
												Revoke
											</Button>
										</div>
									</div>

									{#if link.expiry}
										<div class="font-mono text-[10px] text-(--admin-text-muted)">
											Expires: {formatDateTime(link.expiry)}
										</div>
									{/if}
								</div>
							{:else}
								<div class="py-4 text-center text-xs text-(--admin-text-muted)">
									No active share links.
								</div>
							{/each}
						</div>
					</div>
				</div>
			{/if}
		</div>
	</div>

	{#if file.type === 'video'}
		<Modal bind:open={showTranscode} title="Transcode video" size="lg">
			{#if showTranscode}
				<svelte:boundary>
					{const mod = await loadTranscodeModal()}
					<mod.default {file} onClose={() => (showTranscode = false)} />
				</svelte:boundary>
			{/if}
		</Modal>
	{/if}
</div>

<style>
	.media-checkerboard {
		background-color: var(--color-surface-100);
		background-image:
			linear-gradient(45deg, var(--color-surface-200) 25%, transparent 25%),
			linear-gradient(-45deg, var(--color-surface-200) 25%, transparent 25%),
			linear-gradient(45deg, transparent 75%, var(--color-surface-200) 75%),
			linear-gradient(-45deg, transparent 75%, var(--color-surface-200) 75%);
		background-size: 12px 12px;
		background-position:
			0 0,
			0 6px,
			6px -6px,
			-6px 0;
	}

	:global(.dark) .media-checkerboard {
		background-color: var(--color-surface-900);
		background-image:
			linear-gradient(45deg, var(--color-surface-800) 25%, transparent 25%),
			linear-gradient(-45deg, var(--color-surface-800) 25%, transparent 25%),
			linear-gradient(45deg, transparent 75%, var(--color-surface-800) 75%),
			linear-gradient(-45deg, transparent 75%, var(--color-surface-800) 75%);
	}
</style>
