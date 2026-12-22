<!--
@file src/routes/(app)/mediagallery/media-table.svelte
@component
**Table view for the media gallery — Smart Table platform**

### Features:
- Unified chrome tokens (matches entry-list / admin tables)
- `createSmartTable` client mode for local page + column sort
- Keyboard-accessible rows + multi-select (parent-owned set)
- Drag multi-select to sidebar folders or breadcrumbs (same payload as grid)
- Responsive mobile list + desktop table
- Graceful image fallbacks
-->

<script lang="ts">
	import { untrack } from 'svelte';
	import { logger } from '@utils/logger';
	import { createSmartTable } from '@components/ui/smart-table/create-smart-table.svelte';
	import {
		pinCellClass,
		SMART_TABLE,
		SMART_TABLE_ROW_HOVER,
		SMART_TABLE_ROW_SELECTED,
		SMART_TABLE_TD,
		SMART_TABLE_TH,
		SMART_TABLE_THEAD
	} from '@components/ui/smart-table/chrome';
	import Button from '@components/ui/button.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import SmartTableShell from '@components/ui/smart-table/smart-table-shell.svelte';
	import ColumnResizeHandle from '@components/ui/smart-table/column-resize-handle.svelte';
	import MediaTableRowMenu from './media-table-row-menu.svelte';
	import {
		attachImageEvents,
		mediaDisplayUrl,
		mediaPreviewCandidates
	} from '@utils/media/media-utils';
	import { triggerMediaDownload } from '@utils/media/download';
	import type { MediaBase, MediaImage } from '@utils/media/media-models';
	import { normalizeProcessingStatus } from '@utils/media/media-values';
	import { attachDraggable } from '@thisux/sveltednd';
	import {
		MEDIA_DRAG_CONTAINER,
		resolveMediaDragIds,
		suppressNativeDragGhost
	} from '@utils/media/media-dnd';
	import { attachLiftAndCarry } from '@utils/media/media-lift-drag';
	import { formatBytes } from '@utils/file';
	import { toast } from '@src/stores/toast.svelte.ts';
	import {
		button_retry,
		common_error,
		common_media_files,
		Fields_preview,
		mediagallery_assets_loaded_count,
		mediagallery_create_folder,
		mediagallery_drag_to_folder_breadcrumb,
		mediagallery_drop_files,
		mediagallery_name,
		mediagallery_no_media,
		mediagallery_picker_empty_filtered,
		mediagallery_picker_reset_filters,
		mediagallery_size,
		mediagallery_type_placeholder,
		mediagallery_upload_first,
		trash_th_actions
	} from '@src/paraglide/messages';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import Checkbox from '@components/ui/checkbox.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';

	const loadTagEditorModal = memoizeLazyLoader(
		() => import('@src/components/media/tag-editor/tag-editor-modal.svelte')
	);

	interface Props {
		filteredFiles?: (MediaBase | MediaImage)[];
		isSelectionMode?: boolean;
		selectedFiles: SvelteSet<string>;
		publishedMediaIds?: SvelteSet<string>;
		/** Ids currently undergoing deletion (parent-owned mutation lock). */
		deletingIds?: SvelteSet<string>;
		/** Shows SmartTableLoading skeleton when true. */
		loading?: boolean;
		/** Gallery fetch error — renders an inline `role="alert"` Retry card. */
		loadError?: string | null;
		/** Retries loading the gallery after `loadError`. */
		onRetryLoad?: () => void;
		/** The folder holds server pages the client has not fetched yet. */
		serverHasMore?: boolean;
		/** Folder total from the server (the paginated slice is smaller). */
		serverTotal?: number;
		/** Rows already fetched from the server (before client filters). */
		serverLoaded?: number;
		/** A server page request is in flight (parent-owned). */
		isLoadingMore?: boolean;
		/** Asks the parent for the next server page. */
		onLoadMore?: () => void;
		ondeleteImage?: (file: MediaBase | MediaImage) => void | Promise<void>;
		onDownloadFile?: (file: MediaBase | MediaImage) => void;
		onEditImage?: (file: MediaImage) => void;
		/** Opens the quick focal-point modal (images only). */
		onSetFocalPoint?: (file: MediaImage) => void;
		onUpdateImage?: (file: MediaImage) => void;
		onOpenFileDetails?: (file: MediaBase | MediaImage) => void;
		/** True when a search/filter is narrowing the folder — drives the filtered-empty state. */
		hasActiveFilters?: boolean;
		onClearFilters?: () => void;
		/** Triggers file upload from the empty state CTA. */
		onUpload?: () => void;
		/** Opens folder creation from the empty state CTA. */
		onCreateFolder?: () => void;
	}

	let {
		filteredFiles = [],
		isSelectionMode = false,
		selectedFiles = $bindable(),
		publishedMediaIds = $bindable(new SvelteSet<string>()),
		deletingIds = new SvelteSet<string>(),
		loading = false,
		loadError = null,
		onRetryLoad = undefined,
		serverHasMore = false,
		serverTotal = 0,
		serverLoaded = 0,
		isLoadingMore = false,
		onLoadMore = () => {},
		ondeleteImage = () => {},
		onDownloadFile = undefined,
		onEditImage = () => {},
		onSetFocalPoint = () => {},
		onUpdateImage = () => {},
		onOpenFileDetails = () => {},
		hasActiveFilters = false,
		onClearFilters = () => {},
		onUpload = undefined,
		onCreateFolder = undefined
	}: Props = $props();

	const previewAttempts = new SvelteMap<string, number>();
	/** Rows whose entire preview ladder failed — file icon + "File missing" badge. */
	const missingImages = new SvelteSet<string>();
	/** Local double-click mutation lock for async delete callbacks. */
	const pendingDeletes = new SvelteSet<string>();
	let lastSelectedId = $state<string | null>(null);
	let showTagModal = $state(false);
	let taggingFile = $state<MediaImage | null>(null);

	const FILTERED_EMPTY_DESCRIPTION = 'Try a different search or filter.';
	const SORT_BTN_CLASS =
		'h-auto! min-w-0! rounded-sm px-1.5! py-1! text-xs! font-semibold! uppercase text-tertiary-600 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--admin-focus-ring) dark:text-primary-400';

	function ariaSortFor(columnKey: string): 'ascending' | 'descending' | 'none' {
		if (smartTable.sort.sortedBy !== columnKey || smartTable.sort.isSorted === 0) return 'none';
		return smartTable.sort.isSorted === 1 ? 'ascending' : 'descending';
	}

	function isDeletingFile(fileId: string): boolean {
		return deletingIds.has(fileId) || pendingDeletes.has(fileId);
	}

	async function triggerDelete(file: MediaBase | MediaImage): Promise<void> {
		const id = fileIdOf(file);
		if (isDeletingFile(id)) return;
		pendingDeletes.add(id);
		try {
			await ondeleteImage(file);
		} finally {
			pendingDeletes.delete(id);
		}
	}

	function triggerDownload(file: MediaBase | MediaImage): void {
		if (onDownloadFile) {
			onDownloadFile(file);
			return;
		}
		const result = triggerMediaDownload(file);
		if (!result.ok) toast.error('Download link unavailable for this asset');
	}

	// Client-mode smart table: local page/sort for filtered gallery slice
	const smartTable = (() => {
		try {
			return createSmartTable({
				mode: 'client',
				// 25 rows ≈ the grid's continuous feel; 10 made the table feel like a
				// separate, much smaller view of the same folder.
				pageSize: 25,
				layoutKey: 'media-gallery-table',
				getRowId: (row) => {
					const r = row as unknown as MediaBase | MediaImage;
					return String(r._id?.toString() || r.filename || '');
				}
			});
		} catch (err) {
			logger.error('[MediaTable] createSmartTable failed:', err);
			// Return a minimal stub so the component doesn't crash entirely
			return {
				rows: [],
				columns: [],
				visibleColumns: [],
				pinned: { start: [], center: [], end: [], ordered: [] },
				density: 'normal' as const,
				sort: { sortedBy: '', isSorted: 0 },
				pagination: { currentPage: 1, pageSize: 25, totalItems: 0, pagesCount: 1 },
				selectedIds: new Set<string>(),
				selectedCount: 0,
				hasSelections: false,
				allSelected: false,
				someSelected: false,
				isEmpty: true,
				mode: 'client' as const,
				virtual: {
					enabled: false,
					startIndex: 0,
					endIndex: 0,
					visibleRows: [],
					spacerTop: 0,
					spacerBottom: 0,
					onScroll: () => {}
				},
				cellPaddingClass: '!p-2',
				columnWidths: {},
				setRows: () => {},
				setColumns: () => {},
				setPaginationMeta: () => {},
				setDensity: () => {},
				setSort: () => {},
				setPage: () => {},
				setPageSize: () => {},
				toggleSelect: () => {},
				toggleSelectIndex: () => {},
				setSelectAll: () => {},
				clearSelection: () => {},
				isSelected: () => false,
				getSelectedRows: () => [],
				getSelectedIds: () => [],
				setColumnVisible: () => {},
				setColumnPin: () => {},
				setColumnWidth: () => {},
				getColumnWidthStyle: () => undefined,
				reorderColumns: () => {},
				persistLayout: () => {},
				getRowId: (row: any, i: number) => String(row?._id || row?.id || i)
			};
		}
	})();

	// Columns are static — set once on mount, not reactive to filteredFiles
	smartTable.setColumns([
		{ key: '_select', label: '', sortable: false, pin: 'start', align: 'center' },
		{ key: 'preview', label: 'Preview', sortable: false, align: 'start' },
		{ key: 'filename', label: 'Name', sortable: true, align: 'start' },
		{ key: 'size', label: 'Size', sortable: true, align: 'end' },
		{ key: 'type', label: 'Type', sortable: true, align: 'end' },
		{ key: '_actions', label: 'Actions', sortable: false, pin: 'end', align: 'end' }
	]);

	$effect(() => {
		// Read outside untrack so the effect actually depends on filteredFiles —
		// reading it only inside untrack leaves the effect with no dependencies and
		// it would run once on mount, freezing the table on search/filter/upload.
		const files = filteredFiles;
		untrack(() => smartTable.setRows(files as unknown as Record<string, unknown>[]));
	});

	const paginatedFiles = $derived(smartTable.rows as unknown as (MediaBase | MediaImage)[]);
	const currentPage = $derived(smartTable.pagination.currentPage);
	const rowsPerPage = $derived(smartTable.pagination.pageSize);
	const pagesCount = $derived(smartTable.pagination.pagesCount);
	const totalItems = $derived(smartTable.pagination.totalItems);

	function openTagEditor(file: MediaImage) {
		taggingFile = file;
		showTagModal = true;
	}

	function typeLabel(file: MediaBase | MediaImage): string {
		return ((file as MediaImage).mimeType?.split('/')[1] || file.type || 'file').toString();
	}

	const pageFileIds = $derived(paginatedFiles.map((file) => file._id?.toString() || file.filename));

	const allPageSelected = $derived(
		pageFileIds.length > 0 && pageFileIds.every((id) => selectedFiles.has(id))
	);

	const somePageSelected = $derived(
		pageFileIds.some((id) => selectedFiles.has(id)) && !allPageSelected
	);

	const headerCheckboxState = $derived(
		allPageSelected ? true : somePageSelected ? 'indeterminate' : false
	);

	function toggleSelectAll() {
		if (allPageSelected) {
			for (const id of pageFileIds) selectedFiles.delete(id);
		} else {
			for (const id of pageFileIds) selectedFiles.add(id);
		}
	}

	function toggleSelection(file: MediaBase | MediaImage) {
		const fileId = file._id?.toString() || file.filename;
		if (selectedFiles.has(fileId)) {
			selectedFiles.delete(fileId);
		} else {
			selectedFiles.add(fileId);
		}
	}

	function fileIdOf(file: MediaBase | MediaImage): string {
		return file._id?.toString() || file.filename;
	}

	/**
	 * Per-row preview state key. The candidate ladder is part of the key so a
	 * newly generated thumbnail restarts the ladder instead of inheriting a
	 * stale failure.
	 */
	function previewKeyOf(fileId: string, candidates: string[]): string {
		return `${fileId}\u0000${candidates.join('\u0001')}`;
	}

	/** Walk the rendition ladder on `<img>` errors; mark the row missing when it is exhausted. */
	function handlePreviewError(candidates: string[], previewKey: string, attemptedIndex: number) {
		const index = previewAttempts.get(previewKey) ?? 0;
		// The mobile list and the desktop table render the same row; a stale error
		// from the other `<img>` must not advance the ladder twice.
		if (attemptedIndex !== index) return;
		if (index < candidates.length - 1) {
			previewAttempts.set(previewKey, index + 1);
			return;
		}
		missingImages.add(previewKey);
	}

	/** Shift-click selects the whole range on the current table page. */
	function selectWithRange(file: MediaBase | MediaImage, shiftKey: boolean) {
		const fileId = fileIdOf(file);
		if (shiftKey && lastSelectedId) {
			const ids = paginatedFiles.map(fileIdOf);
			const from = ids.indexOf(lastSelectedId);
			const to = ids.indexOf(fileId);
			if (from !== -1 && to !== -1) {
				const [start, end] = from < to ? [from, to] : [to, from];
				for (let i = start; i <= end; i++) selectedFiles.add(ids[i]);
				return;
			}
		}
		toggleSelection(file);
		lastSelectedId = fileId;
	}

	function processingStatusOf(file: MediaBase | MediaImage): 'processing' | 'ready' | 'failed' {
		return (
			normalizeProcessingStatus(
				(file.metadata as Record<string, unknown> | undefined)?.processingStatus
			) ?? 'ready'
		);
	}

	/** Narrowing helpers keep the template free of TS `as` casts for the DOM test compiler. */
	function imageOf(file: MediaBase | MediaImage): MediaImage {
		return file as MediaImage;
	}

	function filePathOf(file: MediaBase | MediaImage): string {
		return (file as MediaImage).path ?? '';
	}

	function fileSizeOf(file: MediaBase | MediaImage): number {
		return (file as MediaImage).size ?? 0;
	}

	function handleRowClick(file: MediaBase | MediaImage, event?: MouseEvent) {
		if (!isSelectionMode) {
			onOpenFileDetails(file);
			return;
		}
		selectWithRange(file, event?.shiftKey ?? false);
	}

	function handleKeyDown(e: KeyboardEvent, file: MediaBase | MediaImage) {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			if (!isSelectionMode) {
				onOpenFileDetails(file);
			} else {
				toggleSelection(file);
				lastSelectedId = fileIdOf(file);
			}
		}
	}

	function onUpdatePage(page: number) {
		smartTable.setPage(page);
	}

	function onUpdateRowsPerPage(rows: number) {
		smartTable.setPageSize(rows);
	}
</script>

<AdminCard class="flex min-h-0 w-full flex-1 flex-col" data-testid="media-table">
	{#if loadError && filteredFiles.length === 0}
		<div
			class="preset-tonal-error m-3 flex flex-1 flex-col items-center justify-center gap-3 rounded-(--admin-radius-card) border border-error-500/30 p-6 text-center dark:border-error-500/40"
			role="alert"
			data-testid="media-table-error"
		>
			<iconify-icon icon="mdi:alert-circle-outline" width="32" aria-hidden="true"></iconify-icon>
			<div class="space-y-1">
				<h3 class="text-base font-semibold">{common_error()}</h3>
				<p class="max-w-md text-sm">{loadError}</p>
			</div>
			{#if onRetryLoad}
				<Button
					variant="tertiary"
					size="sm"
					leadingIcon="mdi:refresh"
					onclick={onRetryLoad}
					data-testid="media-table-error-retry"
				>
					{button_retry()}
				</Button>
			{/if}
		</div>
	{:else}
		<SmartTableShell
			{loading}
			empty={filteredFiles.length === 0}
			emptyTitle={hasActiveFilters ? mediagallery_picker_empty_filtered() : mediagallery_no_media()}
			emptyDescription={hasActiveFilters ? FILTERED_EMPTY_DESCRIPTION : mediagallery_drop_files()}
			emptyIcon={hasActiveFilters ? 'mdi:filter-off-outline' : 'mdi:image-plus-outline'}
			{currentPage}
			{rowsPerPage}
			{pagesCount}
			{totalItems}
			{onUpdatePage}
			{onUpdateRowsPerPage}
			scrollClass="media-table-scroll"
		>
			{#snippet emptyAction()}
				{#if hasActiveFilters}
					<Button
						variant="primary"
						onclick={onClearFilters}
						data-testid="media-table-reset-filters"
					>
						<iconify-icon
							icon="mdi:filter-remove-outline"
							width="16"
							aria-hidden="true"
						></iconify-icon>
						{mediagallery_picker_reset_filters()}
					</Button>
				{:else if onUpload || onCreateFolder}
					<div class="flex flex-wrap items-center justify-center gap-2">
						{#if onUpload}
							<Button variant="primary" onclick={onUpload} data-testid="media-table-empty-upload">
								<iconify-icon icon="mdi:upload" width="16" aria-hidden="true"></iconify-icon>
								{mediagallery_upload_first()}
							</Button>
						{/if}
						{#if onCreateFolder}
							<Button
								variant="secondary"
								onclick={onCreateFolder}
								data-testid="media-table-empty-folder"
							>
								<iconify-icon icon="mdi:folder-plus" width="16" aria-hidden="true"></iconify-icon>
								{mediagallery_create_folder()}
							</Button>
						{/if}
					</div>
				{/if}
			{/snippet}
			<!-- Mobile: compact list rows (no table — fits viewport without scroll) -->
			<div class="flex flex-col md:hidden" role="table" aria-label={common_media_files()}>
				<div
					class="{SMART_TABLE_THEAD} flex items-center gap-3 px-2 py-2.5 backdrop-blur-sm"
					role="row"
				>
					<div
						class="shrink-0"
						role="columnheader"
						tabindex="-1"
						onclick={(e) => e.stopPropagation()}
						onkeydown={(e) => {
							if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
						}}
					>
						<Checkbox
							class="w-auto"
							checked={headerCheckboxState}
							onchange={toggleSelectAll}
							label="Select all on this page"
							hideLabel
							size="sm"
						/>
					</div>
					<div class="w-10 shrink-0" role="columnheader" aria-hidden="true"></div>
					<div
						class="min-w-0 flex-1 text-[10px] font-semibold uppercase tracking-wider text-(--admin-text-muted)"
						role="columnheader"
					>
						{mediagallery_name()}
					</div>
					<div
						class="w-16 shrink-0 text-end text-[10px] font-semibold uppercase tracking-wider text-(--admin-text-muted)"
						role="columnheader"
					>
						<span class="sr-only">{trash_th_actions()}</span>
					</div>
				</div>

				{#each paginatedFiles as file (file._id || file.filename)}
					{const fileId = $derived(file._id?.toString() || file.filename)}
					{const processing = $derived(processingStatusOf(file))}
					{const inUse = $derived(publishedMediaIds.has(fileId))}
					{const isImage = $derived(file.type === 'image')}
					{const candidateUrls = $derived(
						mediaPreviewCandidates(file, 'thumbnail', {
							includeOriginal: isImage
						})
					)}
					{const previewKey = $derived(previewKeyOf(fileId, candidateUrls))}
					{const previewIndex = $derived(previewAttempts.get(previewKey) ?? 0)}
					{const previewFailed = $derived(
						missingImages.has(previewKey) || (isImage && candidateUrls.length === 0)
					)}

					<div
						class="flex cursor-grab items-center gap-3 border-b border-s-2 border-s-transparent border-surface-500/30 px-2 py-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--admin-focus-ring) active:cursor-grabbing dark:border-surface-500/40
							{selectedFiles.has(fileId)
							? `border-s-primary-500 ${SMART_TABLE_ROW_SELECTED}`
							: SMART_TABLE_ROW_HOVER}"
						role="row"
						tabindex="0"
						aria-selected={selectedFiles.has(fileId)}
						{@attach attachLiftAndCarry(() => ({
							container: MEDIA_DRAG_CONTAINER,
							dragData: {
								ids: resolveMediaDragIds(fileId, selectedFiles),
								preview: {
									filename: file.filename,
									url: file.type === 'image' ? mediaDisplayUrl(file, 'thumbnail') : undefined,
									type: file.type
								}
							},
							interactive: ['[data-no-drag]'],
							attributes: { draggingClass: 'opacity-50' }
						}))}
						ondragstart={suppressNativeDragGhost}
						title={mediagallery_drag_to_folder_breadcrumb()}
						onclick={(e) => handleRowClick(file, e)}
						onkeydown={(e) => handleKeyDown(e, file)}
					>
						<div
							class="shrink-0"
							data-no-drag
							role="cell"
							tabindex="-1"
							onclick={(e) => e.stopPropagation()}
							onkeydown={(e) => {
								if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
							}}
						>
							<Checkbox
								class="w-auto"
								checked={selectedFiles.has(fileId)}
								onchange={() => {
									lastSelectedId = fileId;
									toggleSelection(file);
								}}
								label="Select {file.filename}"
								hideLabel
								size="sm"
							/>
						</div>

						<div class="shrink-0" role="cell">
							<div
								class="media-thumb-checkerboard flex h-10 w-10 items-center justify-center overflow-hidden rounded"
							>
								{#if candidateUrls.length > 0 && !previewFailed}
									<img
										src={candidateUrls[previewIndex] ?? ''}
										alt=""
										class="pointer-events-none h-full w-full {isImage
											? 'object-cover'
											: 'object-contain bg-white'}"
										loading="lazy"
										decoding="async"
										draggable="false"
										crossorigin="anonymous"
										{@attach attachImageEvents(() => ({
											onError: () => handlePreviewError(candidateUrls, previewKey, previewIndex)
										}))}
									/>
								{:else if isImage}
									<iconify-icon
										icon="mdi:image-off-outline"
										width="18"
										class="text-(--admin-text-muted)"
									></iconify-icon>
								{:else}
									<iconify-icon
										icon="mdi:file-document-outline"
										width="18"
										class="text-(--admin-text-muted)"
									></iconify-icon>
								{/if}
							</div>
						</div>

						<div class="min-w-0 flex-1 overflow-hidden pe-1" role="cell">
							<div
								class="truncate text-sm font-medium leading-snug"
								dir="auto"
								title={file.filename}
							>
								{file.filename}
							</div>
							{#if processing !== 'ready' || inUse || previewFailed}
								<div class="mt-0.5 flex flex-wrap items-center gap-1">
									{#if previewFailed}
										<span
											class="preset-tonal-error rounded-full border border-error-500/30 px-1.5 py-0.5 text-[10px] font-semibold dark:border-error-500/40"
											title="File missing — open the file details to replace it"
										>
											File missing
										</span>
									{/if}
									{#if processing === 'processing'}
										<span
											class="rounded-full bg-warning-500 px-1.5 py-0.5 text-[10px] font-semibold text-surface-950"
										>
											Processing
										</span>
									{:else if processing === 'failed'}
										<span
											class="rounded-full bg-error-500 px-1.5 py-0.5 text-[10px] font-semibold text-white"
										>
											Failed
										</span>
									{/if}
									{#if inUse}
										<span
											class="rounded-full bg-tertiary-600 px-1.5 py-0.5 text-[10px] font-semibold text-white dark:bg-primary-500 dark:text-surface-950"
										>
											In use
										</span>
									{/if}
								</div>
							{/if}
							<div
								class="mt-0.5 truncate font-mono text-[10px] text-(--admin-text-muted)"
								title={filePathOf(file)}
							>
								{formatBytes(fileSizeOf(file))} · {typeLabel(file).toUpperCase()}
							</div>
						</div>

						<div
							class="shrink-0"
							data-no-drag
							role="cell"
							tabindex="-1"
							onclick={(e) => e.stopPropagation()}
							onkeydown={(e) => {
								if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
							}}
						>
							<MediaTableRowMenu
								{file}
								onDetails={() => onOpenFileDetails(file)}
								onEdit={() => onEditImage(imageOf(file))}
								onFocal={() => onSetFocalPoint(imageOf(file))}
								onTags={() => openTagEditor(imageOf(file))}
								onDownload={() => triggerDownload(file)}
								onDelete={() => void triggerDelete(file)}
								isDeleting={isDeletingFile(fileId)}
							/>
						</div>
					</div>
				{/each}
			</div>

			<!-- Desktop: full table (shared Smart Table chrome) -->
			<table class="media-table {SMART_TABLE} max-md:hidden lg:table-fixed">
				<colgroup>
					<col class="media-table-col-select" style={smartTable.getColumnWidthStyle('_select')} />
					<col class="media-table-col-preview" style={smartTable.getColumnWidthStyle('preview')} />
					<col class="media-table-col-name" style={smartTable.getColumnWidthStyle('filename')} />
					<col class="media-table-col-size" style={smartTable.getColumnWidthStyle('size')} />
					<col class="media-table-col-type" style={smartTable.getColumnWidthStyle('type')} />
					<col class="media-table-col-actions" style={smartTable.getColumnWidthStyle('_actions')} />
				</colgroup>
				<thead class={SMART_TABLE_THEAD}>
					<tr
						class="border-b border-surface-500/30 text-xs uppercase tracking-wide dark:border-surface-600"
					>
						<th
							scope="col"
							class="media-table-select {SMART_TABLE_TH} {pinCellClass('start')} w-9 shrink-0"
							onclick={(e) => e.stopPropagation()}
						>
							<div class="flex justify-center">
								<Checkbox
									class="w-auto"
									checked={headerCheckboxState}
									onchange={toggleSelectAll}
									label="Select all on this page"
									hideLabel
									size="sm"
								/>
							</div>
						</th>
						<th
							scope="col"
							class="media-table-preview relative {SMART_TABLE_TH} w-16 shrink-0 text-start!"
							style={smartTable.getColumnWidthStyle('preview')}
						>
							<span>{Fields_preview()}</span>
							<ColumnResizeHandle columnKey="preview" onResize={smartTable.setColumnWidth} />
						</th>
						<th
							scope="col"
							aria-sort={ariaSortFor('filename')}
							class="media-table-name relative {SMART_TABLE_TH} min-w-0 text-start!"
							style={smartTable.getColumnWidthStyle('filename')}
						>
							<Button
								type="button"
								variant="transparent"
								size="sm"
								class={SORT_BTN_CLASS}
								onclick={() => smartTable.setSort('filename')}
							>
								{mediagallery_name()}
								{#if smartTable.sort.sortedBy === 'filename' && smartTable.sort.isSorted !== 0}
									<iconify-icon
										icon={smartTable.sort.isSorted === 1 ? 'mdi:arrow-up' : 'mdi:arrow-down'}
										width="14"
										class="ms-0.5 inline"
										aria-hidden="true"
									></iconify-icon>
								{/if}
							</Button>
							<ColumnResizeHandle columnKey="filename" onResize={smartTable.setColumnWidth} />
						</th>
						<th
							scope="col"
							aria-sort={ariaSortFor('size')}
							class="media-table-size relative {SMART_TABLE_TH} hidden shrink-0 whitespace-nowrap text-end! sm:table-cell"
							style={smartTable.getColumnWidthStyle('size')}
						>
							<Button
								type="button"
								variant="transparent"
								size="sm"
								class={SORT_BTN_CLASS}
								onclick={() => smartTable.setSort('size')}
							>
								{mediagallery_size()}
								{#if smartTable.sort.sortedBy === 'size' && smartTable.sort.isSorted !== 0}
									<iconify-icon
										icon={smartTable.sort.isSorted === 1 ? 'mdi:arrow-up' : 'mdi:arrow-down'}
										width="14"
										class="ms-0.5 inline"
										aria-hidden="true"
									></iconify-icon>
								{/if}
							</Button>
							<ColumnResizeHandle columnKey="size" onResize={smartTable.setColumnWidth} />
						</th>
						<th
							scope="col"
							aria-sort={ariaSortFor('type')}
							class="media-table-type relative {SMART_TABLE_TH} hidden shrink-0 whitespace-nowrap text-end! md:table-cell"
							style={smartTable.getColumnWidthStyle('type')}
						>
							<Button
								type="button"
								variant="transparent"
								size="sm"
								class={SORT_BTN_CLASS}
								onclick={() => smartTable.setSort('type')}
							>
								{mediagallery_type_placeholder()}
								{#if smartTable.sort.sortedBy === 'type' && smartTable.sort.isSorted !== 0}
									<iconify-icon
										icon={smartTable.sort.isSorted === 1 ? 'mdi:arrow-up' : 'mdi:arrow-down'}
										width="14"
										class="ms-0.5 inline"
										aria-hidden="true"
									></iconify-icon>
								{/if}
							</Button>
							<ColumnResizeHandle columnKey="type" onResize={smartTable.setColumnWidth} />
						</th>
						<th
							scope="col"
							class="media-table-actions {SMART_TABLE_TH} {pinCellClass(
								'end'
							)} w-11 shrink-0 text-end!"
						>
							{trash_th_actions()}
						</th>
					</tr>
				</thead>

				<tbody>
					{#each paginatedFiles as file (file._id || file.filename)}
						{const fileId = $derived(file._id?.toString() || file.filename)}
						{const processing = $derived(processingStatusOf(file))}
						{const inUse = $derived(publishedMediaIds.has(fileId))}
						{const isImage = $derived(file.type === 'image')}
						{const candidateUrls = $derived(
							mediaPreviewCandidates(file, 'thumbnail', {
								includeOriginal: isImage
							})
						)}
						{const previewKey = $derived(previewKeyOf(fileId, candidateUrls))}
						{const previewIndex = $derived(previewAttempts.get(previewKey) ?? 0)}
						{const previewFailed = $derived(
							missingImages.has(previewKey) || (isImage && candidateUrls.length === 0)
						)}

						<tr
							class="group cursor-grab border-b border-surface-500/30 align-middle last:border-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--admin-focus-ring) active:cursor-grabbing dark:border-surface-500/40
								{selectedFiles.has(fileId) ? SMART_TABLE_ROW_SELECTED : SMART_TABLE_ROW_HOVER}"
							onclick={(e) => handleRowClick(file, e)}
							onkeydown={(e) => handleKeyDown(e, file)}
							tabindex="0"
							aria-selected={selectedFiles.has(fileId)}
							{@attach attachDraggable(() => ({
								container: MEDIA_DRAG_CONTAINER,
								dragData: {
									ids: resolveMediaDragIds(fileId, selectedFiles),
									preview: {
										filename: file.filename,
										url: file.type === 'image' ? mediaDisplayUrl(file, 'thumbnail') : undefined,
										type: file.type
									}
								},
								interactive: ['[data-no-drag]'],
								attributes: { draggingClass: 'opacity-50' }
							}))}
							ondragstart={suppressNativeDragGhost}
							title={mediagallery_drag_to_folder_breadcrumb()}
						>
							<td
								class="media-table-select {SMART_TABLE_TD} {pinCellClass(
									'start'
								)} w-9 shrink-0 border-s-2! {selectedFiles.has(fileId)
									? 'border-s-primary-500!'
									: 'border-s-transparent!'}"
								data-no-drag
								onclick={(e) => e.stopPropagation()}
							>
								<div class="flex justify-center">
									<Checkbox
										class="w-auto"
										checked={selectedFiles.has(fileId)}
										onchange={() => {
											lastSelectedId = fileId;
											toggleSelection(file);
										}}
										label="Select {file.filename}"
										hideLabel
										size="sm"
									/>
								</div>
							</td>
							<td class="media-table-preview {SMART_TABLE_TD} w-16 shrink-0">
								<div
									class="media-thumb-checkerboard flex h-10 w-11 items-center justify-center overflow-hidden rounded sm:h-11 sm:w-12"
								>
									{#if candidateUrls.length > 0 && !previewFailed}
										<img
											src={candidateUrls[previewIndex] ?? ''}
											alt=""
											class="pointer-events-none h-full w-full {isImage
												? 'object-cover'
												: 'object-contain bg-white'}"
											loading="lazy"
											decoding="async"
											draggable="false"
											crossorigin="anonymous"
											{@attach attachImageEvents(() => ({
												onError: () => handlePreviewError(candidateUrls, previewKey, previewIndex)
											}))}
										/>
									{:else if isImage}
										<iconify-icon
											icon="mdi:image-off-outline"
											width="20"
											class="text-(--admin-text-muted)"
										></iconify-icon>
									{:else}
										<iconify-icon
											icon="mdi:file-document-outline"
											width="20"
											class="text-(--admin-text-muted)"
										></iconify-icon>
									{/if}
								</div>
							</td>
							<td class="media-table-name {SMART_TABLE_TD} min-w-0 overflow-hidden text-start!">
								<div class="truncate text-sm font-medium" dir="auto" title={file.filename}>
									{file.filename}
								</div>
								{#if processing !== 'ready' || inUse || previewFailed}
									<div class="mt-0.5 flex flex-wrap items-center gap-1">
										{#if previewFailed}
											<span
												class="preset-tonal-error rounded-full border border-error-500/30 px-1.5 py-0.5 text-[10px] font-semibold dark:border-error-500/40"
												title="File missing — open the file details to replace it"
											>
												File missing
											</span>
										{/if}
										{#if processing === 'processing'}
											<span
												class="rounded-full bg-warning-500 px-1.5 py-0.5 text-[10px] font-semibold text-surface-950"
											>
												Processing
											</span>
										{:else if processing === 'failed'}
											<span
												class="rounded-full bg-error-500 px-1.5 py-0.5 text-[10px] font-semibold text-white"
											>
												Failed
											</span>
										{/if}
										{#if inUse}
											<span
												class="rounded-full bg-tertiary-600 px-1.5 py-0.5 text-[10px] font-semibold text-white dark:bg-primary-500 dark:text-surface-950"
											>
												In use
											</span>
										{/if}
									</div>
								{/if}
								<div
									class="media-table-path hidden font-mono text-[10px] text-(--admin-text-muted) sm:block dark:text-(--admin-text-muted)"
									title={filePathOf(file)}
								>
									{filePathOf(file)}
								</div>
							</td>
							<td
								class="media-table-size {SMART_TABLE_TD} hidden shrink-0 whitespace-nowrap text-end! font-mono text-xs tabular-nums text-(--admin-text-muted) sm:table-cell"
							>
								{formatBytes(fileSizeOf(file))}
							</td>
							<td
								class="media-table-type {SMART_TABLE_TD} hidden shrink-0 whitespace-nowrap text-end! md:table-cell"
							>
								<span class="font-mono text-[10px] uppercase text-(--admin-text-muted)">
									{typeLabel(file)}
								</span>
							</td>
							<td
								class="media-table-actions {SMART_TABLE_TD} {pinCellClass('end')} w-11 shrink-0"
								data-no-drag
								onclick={(e) => e.stopPropagation()}
							>
								<MediaTableRowMenu
									{file}
									onDetails={() => onOpenFileDetails(file)}
									onEdit={() => onEditImage(imageOf(file))}
									onFocal={() => onSetFocalPoint(imageOf(file))}
									onTags={() => openTagEditor(imageOf(file))}
									onDownload={() => triggerDownload(file)}
									onDelete={() => void triggerDelete(file)}
									isDeleting={isDeletingFile(fileId)}
								/>
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</SmartTableShell>
	{/if}

	<!--
		Table pagination only ranges over fetched rows (client mode), so a folder
		holding more than one server page needs its own explicit advance.
	-->
	{#if serverHasMore || isLoadingMore}
		<div
			class="flex shrink-0 items-center justify-center gap-2 border-t border-(--admin-border-default) p-2"
		>
			<Button
				variant="surface"
				size="sm"
				onclick={onLoadMore}
				disabled={isLoadingMore}
				aria-busy={isLoadingMore}
				data-testid="media-table-load-more"
				class="h-10 gap-1.5 px-3"
			>
				<iconify-icon
					icon={isLoadingMore ? 'mdi:loading' : 'mdi:chevron-down'}
					width="16"
					class={isLoadingMore ? 'animate-spin' : ''}
					aria-hidden="true"
				></iconify-icon>
				<span>{isLoadingMore ? 'Loading more…' : 'Load more assets'}</span>
			</Button>
			{#if serverTotal > serverLoaded}
				<p class="text-xs text-(--admin-text-muted)">
					{mediagallery_assets_loaded_count({ loaded: serverLoaded, total: serverTotal })}
				</p>
			{/if}
		</div>
	{/if}
</AdminCard>

{#if showTagModal}
	<svelte:boundary>
		{const mod = await loadTagEditorModal()}
		<mod.default
			bind:show={showTagModal}
			bind:file={taggingFile}
			onUpdate={onUpdateImage}
			hideGenerate={true}
		/>
		{#snippet pending()}{/snippet}
	</svelte:boundary>
{/if}

<style>
	.media-table {
		--media-table-gap: 0.75rem;
		--media-table-gap-wide: 1rem;
	}

	/* Name column always absorbs leftover space; truncates instead of collapsing */
	.media-table-col-name {
		width: auto;
		min-width: 0;
	}

	.media-table-name {
		min-width: 0;
		overflow: hidden;
	}

	.media-table-select,
	.media-table-preview,
	.media-table-name,
	.media-table-type {
		padding-inline-end: var(--media-table-gap);
	}

	.media-table-size {
		padding-inline-end: var(--media-table-gap-wide);
	}

	.media-table-actions {
		padding-inline-start: 0.25rem;
		white-space: nowrap;
	}

	/* Hidden columns must not reserve width on small tablet */
	@media (max-width: 639px) {
		.media-table-col-size {
			width: 0;
		}
	}

	@media (max-width: 767px) {
		.media-table-col-type {
			width: 0;
		}
	}

	@media (min-width: 640px) {
		.media-table {
			--media-table-gap: 1.5rem;
			--media-table-gap-wide: 2rem;
		}
	}

	@media (min-width: 768px) {
		.media-table {
			--media-table-gap: 2rem;
			--media-table-gap-wide: 2.5rem;
		}
	}

	@media (min-width: 1024px) {
		.media-table {
			--media-table-gap: 3.5rem;
			--media-table-gap-wide: 4.5rem;
		}

		.media-table-col-select {
			width: 6.5rem;
		}

		.media-table-col-preview {
			width: 7.5rem;
		}

		.media-table-col-size {
			width: 8.5rem;
		}

		.media-table-col-type {
			width: 7.5rem;
		}

		.media-table-col-actions {
			width: 6.5rem;
		}

		.media-table-name {
			width: 100%;
			max-width: 0;
		}
	}

	@media (min-width: 1280px) {
		.media-table {
			--media-table-gap: 4rem;
			--media-table-gap-wide: 5rem;
		}
	}

	.media-table-path {
		max-width: 200px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.media-thumb-checkerboard {
		background-color: var(--color-surface-100);
		background-image:
			linear-gradient(45deg, var(--color-surface-200) 25%, transparent 25%),
			linear-gradient(-45deg, var(--color-surface-200) 25%, transparent 25%),
			linear-gradient(45deg, transparent 75%, var(--color-surface-200) 75%),
			linear-gradient(-45deg, transparent 75%, var(--color-surface-200) 75%);
		background-size: 8px 8px;
		background-position:
			0 0,
			0 4px,
			4px -4px,
			-4px 0;
	}

	:global(.dark) .media-thumb-checkerboard {
		background-color: var(--color-surface-900);
		background-image:
			linear-gradient(45deg, var(--color-surface-800) 25%, transparent 25%),
			linear-gradient(-45deg, var(--color-surface-800) 25%, transparent 25%),
			linear-gradient(45deg, transparent 75%, var(--color-surface-800) 75%),
			linear-gradient(-45deg, transparent 75%, var(--color-surface-800) 75%);
	}

	.media-table-scroll {
		scrollbar-width: thin;
		scrollbar-color: var(--color-surface-300) transparent;
	}

	.media-table-scroll::-webkit-scrollbar {
		width: 6px;
		height: 6px;
	}

	.media-table-scroll::-webkit-scrollbar-thumb {
		border-radius: 4px;
		background: var(--color-surface-300);
	}

	:global(.dark) .media-table-scroll::-webkit-scrollbar-thumb {
		background: var(--color-surface-700);
	}
</style>
