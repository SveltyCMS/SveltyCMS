<!--
@file src/routes/(app)/config/collectionbuilder/+page.svelte
@component
**Collection Builder Management Interface**

Main entry point for managing collections and categories with visual organization.
Provides drag-and-drop hierarchical organization and quick create workflows.

### Features
- **Visual Organization**: TreeView with drag-and-drop support
- **Quick Create**: Modal-based creation for categories and collections
- **Batch Operations**: Stage multiple changes before saving
- **Real-time Validation**: Prevent invalid hierarchies and duplicates
- **Undo Support**: Track pending changes before persistence

### Props
- `data.contentStructure` - Array of ContentNode objects representing current hierarchy
- `data.user` - Current authenticated user information
- `data.isAdmin` - Whether user has admin privileges

### State Management
- `currentConfig` - Working copy of content structure
- `nodesToSave` - Pending operations to persist
- `isLoading` - Global loading state for async operations

### Server Actions
- `?/saveConfig` - Persists organizational changes
- `?/deleteCollections` - Deletes collections or categories

### Keyboard Shortcuts
None (TreeView has its own keyboard navigation)

@example
<CollectionBuilder data={{ contentStructure, user, isAdmin }} />
-->
<script lang="ts">
	import { SvelteSet } from 'svelte/reactivity';
	import type { ContentNode, DatabaseId } from '@src/databases/db-interface';
	import { getSchemaPath } from '@src/content/first-collection';
	import { nowISODateString } from '@src/utils/date';
	import { generateUUID } from '@utils/native-utils';
	import { hasDuplicateSiblingName } from '@src/content/content-tree';
	import { getDescendantIds } from './collectionbuilder-utils';
	import { isStructureDirty } from './collectionbuilder-dirty';
	import { rethrow } from '@utils/rethrow';
	import { stripHtml } from '@utils/sanitize-html';
	import {
		button_save,
		builder_clear_category_aria,
		builder_clear_selection,
		builder_introspect_ingest,
		builder_note_instant,
		builder_note_layout,
		builder_quick_start,
		builder_tip_save_changes,
		builder_tip_quick_start,
		builder_tip_introspect,
		builder_tip_add_category,
		builder_tip_add_collection,
		builder_tip_save_no_changes,
		builder_unsaved_changes_part1,
		builder_unsaved_changes_part2,
		builder_unsaved_changes_save,
		collection_add,
		collection_addcategory,
		collection_description,
		collection_pagetitle
	} from '@src/paraglide/messages';
	import TreeViewBoard from '@src/routes/(app)/config/collectionbuilder/nested-content/tree-view-board.svelte';
	// Stores
	import {
		collections,
		setCollection,
		setCollectionValue,
		setDraftContentStructure,
		setContentStructure
	} from '@src/stores/collection-store.svelte';
	import { modeTransitionGuard } from '@src/stores/mode-transition-guard.svelte';
	import { useContent } from '@src/content/context';
	// Native UI Components
	import { toast } from '@src/stores/toast.svelte.ts';
	import { setRouteContext } from '@src/stores/ui-store.svelte.ts';
	import Button from '@components/ui/button.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import Slot from '@components/system/slot.svelte';
	import AdminCard from '@components/admin-card.svelte';
	// Logger
	import { logger } from '@utils/logger';
	import { modalState, createUnsavedLeaveHandler, showConfirm } from '@utils/modal.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import { beforeNavigate, invalidate } from '$app/navigation';
	import { navigateSafely } from '@utils/navigation';
	import { registerHotkey } from '@src/utils/hotkeys';
	import { onMount, untrack } from 'svelte';

	onMount(() => {
		registerHotkey(
			'mod+s',
			() => {
				if (!isLoading && Object.keys(nodesToSave).length > 0) {
					handleSave();
				}
			},
			{ description: 'Save collection structure' }
		);

		registerHotkey(
			'mod+n',
			() => {
				if (isLoading) return;
				const addBtn = document.querySelector<HTMLAnchorElement>(
					'[data-testid="add-collection-button"]'
				);
				if (addBtn) {
					addBtn.click();
					return;
				}
				setupNewCollection();
				// slop:suppress — keyboard-hotkey fallback navigation (no anchor target to preload)
				navigateSafely(newCollectionHref);
			},
			{ description: 'New collection' }
		);
	});

	// Modals are intent-only UI — keep ~1k lines out of the initial builder chunk.
	const loadModalCategory = memoizeLazyLoader(
		() => import('./nested-content/modal-category.svelte')
	);
	const loadModalQuickStart = memoizeLazyLoader(
		() => import('./nested-content/modal-quick-start.svelte')
	);
	const loadModalSchemaIngestion = memoizeLazyLoader(
		() => import('./nested-content/modal-schema-ingestion.svelte')
	);
	import EmptyState from './nested-content/empty-state.svelte';
	import { fade } from 'svelte/transition';

	interface NodeOperation {
		node: ContentNode;
		type: 'create' | 'update' | 'move' | 'rename' | 'delete';
	}

	interface CategoryModalResponse {
		newCategoryIcon: string;
		newCategoryName: string;
		newCategoryDescription?: string;
	}

	const { data } = $props();
	useContent();

	// Both values are replaced immutably so each drag produces one detached draft.
	/**
	 * Seed the draft from page data at init so the SERVER already renders the
	 * real board. Seeding it from a `$effect` (previous behaviour) made SSR emit
	 * the empty state and hydration swap in the whole board — the dominant
	 * layout shift + delay on this route.
	 */
	const initialStructure = untrack(() => (data.contentStructure as unknown as ContentNode[]) ?? []);
	let currentConfig: ContentNode[] = $state.raw(initialStructure);
	let nodesToSave: Record<string, NodeOperation> = $state.raw({});
	let isLoading = $state(false);
	let draftRevision = 0;
	/** Staged Quick-Start preset — materialized (files → DB → store) only on Save. */
	let pendingPresetId: string | null = $state(null);
	/** Staged collection duplicates — each materializes a `.ts` copy on Save. */
	let pendingDuplicates: Array<{ originalName: string; newName: string }> = $state.raw([]);
	/** Single category selected for "add collection" (only one at a time). */
	let selectedCategoryId = $state<string | null>(null);
	/** Incremented when immediate category operations intentionally adopt a server structure. */
	let treeVersion = $state(0);
	/**
	 * Persisted structure this page last loaded or committed. The leave guard
	 * compares the live draft against it because `nodesToSave` is populated by
	 * every drag (all nodes are staged as `move` ops) even when the visible
	 * hierarchy is unchanged — a spurious dirty flag there cancelled navigation.
	 */
	let baselineStructure: ContentNode[] | null = $state.raw(null);

	function captureBaseline(): void {
		baselineStructure = $state.snapshot(currentConfig) as ContentNode[];
	}

	/** Capture the loaded structure once the builder is no longer loading. */
	$effect(() => {
		if (isLoading || baselineStructure !== null) return;
		untrack(captureBaseline);
	});

	const hasUnsavedChanges = $derived(
		!isLoading &&
			(pendingPresetId !== null ||
				pendingDuplicates.length > 0 ||
				// `nodesToSave` is the real staged work. Comparing the tree alone
				// reported dirty on load (SSR vs store hydration shape), which made
				// the native unload prompt cancel a plain navigation.
				(Object.keys(nodesToSave).length > 0 && isStructureDirty(baselineStructure, currentConfig)))
	);

	// A reload or a typed URL is a full-page unload: `beforeNavigate` cannot
	// resume it, so the native prompt is the only way to keep the draft. Register
	// it only while the draft is actually dirty.
	$effect(() => {
		if (typeof window === 'undefined' || !hasUnsavedChanges) return;
		const handler = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', handler);
		return () => window.removeEventListener('beforeunload', handler);
	});

	beforeNavigate(
		createUnsavedLeaveHandler({
			isDirty: () => hasUnsavedChanges,
			body: 'You have unsaved collection or category layout changes. Leave without saving?',
			// slop:suppress — resuming an interrupted navigation after user confirmed discard
			navigate: (href) => navigateSafely(href)
		})
	);

	/**
	 * The visible draft is seeded from page data above. This effect only mirrors
	 * that starting structure into the shared store, once, on the client.
	 */
	let structureStoreSeeded = false;

	$effect(() => {
		const structure = data.contentStructure as unknown as ContentNode[];
		if (structureStoreSeeded || !structure) return;
		structureStoreSeeded = true;
		untrack(() => setContentStructure(structure));
	});

	$effect(() => {
		const sharedStructure = collections.contentStructure as ContentNode[];
		if (!structureStoreSeeded || !sharedStructure?.length) return;

		const hierarchySignature = (nodes: ContentNode[]) =>
			nodes
				.map((node) => `${String(node._id)}:${String(node.parentId ?? '')}:${node.order ?? 0}`)
				.sort()
				.join('|');

		if (hierarchySignature(sharedStructure) === hierarchySignature(currentConfig)) return;

		// The shared store rejects stale layout/SSE responses while a local draft is
		// pending, so a different structure here is a legitimate sidebar edit that
		// was already persisted — adopt it and treat it as the new baseline.
		currentConfig = $state.snapshot(sharedStructure) as ContentNode[];
		captureBaseline();
		treeVersion++;
	});

	async function handleNodeUpdate(updatedNodes: ContentNode[]) {
		logger.debug('[CollectionBuilder] Hierarchy updated via DnD');
		const nextStructure = $state.snapshot(updatedNodes) as ContentNode[];
		draftRevision++;
		currentConfig = nextStructure;

		// Keep left sidebar (and any other contentStructure consumers) in sync immediately.
		// Previously only save/delete called setContentStructure — DnD left the sidebar stale.
		setDraftContentStructure(nextStructure);

		// Stage all nodes as one detached snapshot. The save request and visible
		// draft now refer to the same DnD revision instead of accumulating mutable
		// node references across several drag events.
		const freshOps: Record<string, NodeOperation> = {};
		for (const node of nextStructure) {
			const id = node._id.toString();
			const keepCreate = nodesToSave[id]?.type === 'create';

			// `nextStructure` is already a detached snapshot, so pending operations
			// cannot retain proxies owned by an earlier drag.
			const normalized =
				node.nodeType === 'category' && !node.source
					? { ...node, source: 'builder' as const }
					: node;

			freshOps[id] = {
				type: keepCreate ? 'create' : 'move',
				node: normalized
			};
		}
		nodesToSave = freshOps;
	}

	/**
	 * Stage deletions as `delete` ops + optimistically remove the nodes from the
	 * local draft. With `options.persist` the staged ops are flushed right away
	 * so a confirmed deletion is durable without pressing Save again; otherwise
	 * the ops wait for the Save button.
	 */
	function stageDeletes(idsToDelete: string[], options: { persist?: boolean } = {}) {
		const idSet = new SvelteSet(idsToDelete);
		const ops: Record<string, NodeOperation> = { ...nodesToSave };
		for (const node of currentConfig) {
			const id = node._id?.toString() ?? '';
			if (idSet.has(id)) ops[id] = { type: 'delete', node };
		}
		nodesToSave = ops;
		currentConfig = currentConfig.filter((node) => !idSet.has(node._id?.toString() ?? ''));
		setDraftContentStructure(currentConfig);
		draftRevision++;
		if (options.persist) {
			void handleSave(idsToDelete.length > 1 ? 'Collections deleted' : 'Collection deleted');
			return;
		}
		toast.success(
			idsToDelete.length > 1
				? 'Items staged for deletion. Click Save to persist.'
				: 'Item staged for deletion. Click Save to persist.'
		);
	}

	function handleDeleteNode(node: Partial<ContentNode>) {
		const nodeId = node._id?.toString();
		if (!nodeId) {
			return;
		}

		const isCategory = node.nodeType === 'category';
		if (isCategory) {
			const idsToDelete = getDescendantIds(nodeId, currentConfig);
			const attachedCount = idsToDelete.length - 1; // exclude the category itself
			const body =
				attachedCount > 0
					? `Remove category "${node.name}" and all ${attachedCount} attached collection(s) and sub-categories? This permanently deletes their collections. This cannot be undone.`
					: `Remove category "${node.name}"? This cannot be undone.`;

			showConfirm({
				title: 'Remove Category and Contents?',
				body,
				onConfirm: () => stageDeletes(idsToDelete, { persist: true })
			});
		} else {
			showConfirm({
				title: 'Remove Item?',
				body: `Remove "${node.name}"? This permanently deletes the collection. This cannot be undone.`,
				onConfirm: () => stageDeletes([nodeId], { persist: true })
			});
		}
	}

	function handleDuplicateNode(node: Partial<ContentNode>) {
		if (!node._id) {
			return;
		}
		const original = currentConfig.find((n) => n._id.toString() === node._id?.toString());
		if (!original) {
			return;
		}

		const isCategory = original.nodeType === 'category';
		if (isCategory) {
			// Duplicate only the category (no attached collections)
			const now = nowISODateString();
			const newId = generateUUID() as unknown as DatabaseId;
			const baseName = (original.name || 'category').toString().replace(/\s+/g, '_');
			const newName = `${baseName}_copy`;
			const rootCount = currentConfig.filter((n) => !n.parentId).length;
			const newNode: ContentNode = {
				_id: newId,
				name: newName,
				icon: original.icon,
				path: String(newId),
				order: rootCount,
				translations: original.translations ?? [],
				description: original.description,
				nodeType: original.nodeType,
				source: original.source ?? 'builder',
				parentId: undefined,
				updatedAt: now,
				createdAt: now
			};
			currentConfig = [...currentConfig, newNode];
			setDraftContentStructure(currentConfig);
			nodesToSave = {
				...nodesToSave,
				[newNode._id?.toString() ?? '']: { type: 'create', node: newNode }
			};
			draftRevision++;
			toast.success('Category duplicated. Click Save to persist.');
			return;
		}

		// Single collection duplicate — stage as a `.ts` copy (files own existence,
		// C1). The Save button materializes the source file via `duplicateCollection`.
		const newId = generateUUID() as unknown as DatabaseId;
		const originalName = (
			original.name ||
			(original.collectionDef as { name?: string })?.name ||
			'copy'
		)
			.toString()
			.replace(/\s+/g, '_');
		const newName = `${originalName}_copy`;
		const parentId = original.parentId as DatabaseId | undefined;
		if (hasDuplicateSiblingName(currentConfig, parentId ?? undefined, newName)) {
			toast.warning(
				'A collection with this name already exists at this level. Please choose another name.'
			);
			return;
		}
		const idBasedPath = parentId != null ? `${String(parentId)}.${String(newId)}` : String(newId);

		const now = nowISODateString();
		const newNode: ContentNode = {
			_id: newId,
			name: newName,
			icon: original.icon,
			path: idBasedPath,
			order: original.order,
			translations: original.translations ?? [],
			description: original.description,
			nodeType: original.nodeType,
			source: original.source,
			parentId: parentId ?? undefined,
			updatedAt: now,
			createdAt: now,
			collectionDef: original.collectionDef
				? ({ name: newName, path: idBasedPath } as ContentNode['collectionDef'])
				: undefined
		};

		currentConfig = [...currentConfig, newNode];
		setDraftContentStructure(currentConfig);
		pendingDuplicates = [...pendingDuplicates, { originalName, newName }];
		draftRevision++;
		toast.success('Item duplicated. Click Save to persist change.');
	}

	async function handleSave(successMessage?: string) {
		const savedToast =
			typeof successMessage === 'string' && successMessage
				? successMessage
				: 'Organization updated successfully';
		const items = $state.snapshot(Object.values(nodesToSave)) as NodeOperation[];
		const presetId = pendingPresetId;
		const duplicates = $state.snapshot(pendingDuplicates) as Array<{
			originalName: string;
			newName: string;
		}>;
		if (items.length === 0 && presetId === null && duplicates.length === 0) {
			toast.info('No changes to save.');
			return;
		}

		const submittedStructure = $state.snapshot(currentConfig) as ContentNode[];
		const submittedRevision = draftRevision;

		try {
			isLoading = true;

			// 1. Materialize a staged Quick-Start preset first. Files own collection
			//    existence (C1), so preset creation is the one collection-create path
			//    that may run here — via the dedicated installer (writes `.ts` files,
			//    refreshes the engine, persists the store, then returns the tree).
			if (presetId !== null) {
				const { installTemplateCollections } = await import('./collectionbuilder.remote');
				const result = await installTemplateCollections(presetId);

				if (!('success' in result && result.success)) {
					const message =
						(result as any)?.message ??
						(result as any)?.data?.message ??
						'Failed to install template';
					logger.error('Error installing template:', message);
					toast.error(message);
					return;
				}

				pendingPresetId = null;
				const installed = (result as any).contentStructure as ContentNode[] | undefined;
				if (installed?.length) {
					currentConfig = $state.snapshot(installed) as ContentNode[];
					setDraftContentStructure(currentConfig);
					treeVersion++;
				}
				// The install persists the whole tree server-side; any staged structural
				// ops were against the pre-install draft and are superseded by it.
				nodesToSave = {};
				pendingDuplicates = [];
				captureBaseline();
				await invalidate('app:content');
				toast.success((result as any).message ?? 'Template installed successfully');
				return;
			}

			// 1b. Materialize staged collection duplicates (source `.ts` copy).
			if (duplicates.length > 0) {
				const { duplicateCollection } = await import('./collectionbuilder.remote');
				let committed: ContentNode[] | undefined;
				for (const dup of duplicates) {
					const result = await duplicateCollection(dup);
					if (!('success' in result && result.success)) {
						const message =
							(result as any)?.message ??
							(result as any)?.data?.message ??
							'Failed to duplicate collection';
						logger.error('Error duplicating collection:', message);
						toast.error(message);
						return;
					}
					committed = (result as any).contentStructure as ContentNode[] | undefined;
				}
				pendingDuplicates = [];
				if (committed?.length) {
					currentConfig = $state.snapshot(committed) as ContentNode[];
					setDraftContentStructure(currentConfig);
					treeVersion++;
				}
				nodesToSave = {};
				captureBaseline();
				await invalidate('app:content');
				toast.success('Collection duplicated successfully');
				return;
			}

			// 2. Flush structural ops (move / rename / delete / category-create).
			const { saveContentStructure } = await import('./collectionbuilder.remote');
			const result = await saveContentStructure(items as any);

			if ('success' in result && result.success && result.contentStructure) {
				const userChangedDraftDuringSave = draftRevision !== submittedRevision;

				if (!userChangedDraftDuringSave) {
					currentConfig = submittedStructure;
					setDraftContentStructure(submittedStructure);

					try {
						await invalidate('app:content');
					} catch (error) {
						rethrow(error);
						logger.debug('[CollectionBuilder] Post-save layout refresh failed', error);
					}

					// Layout invalidation may refresh the shared sidebar store. The
					// builder draft remains authoritative for this mounted editor.
					currentConfig = submittedStructure;
					setDraftContentStructure(submittedStructure);
					nodesToSave = {};
					captureBaseline();
					toast.success(savedToast);
				} else {
					// A later drag happened while the request was in flight. The
					// submitted revision saved successfully; the newer draft remains.
					setDraftContentStructure(currentConfig);
					toast.success('Organization updated; newer changes remain unsaved.');
				}
			} else {
				const message = (result as any).message ?? 'Failed to save';
				logger.error('Error saving categories:', message);
				const isDuplicateName =
					typeof message === 'string' &&
					(message.includes('already exists at this level') ||
						message.includes('already exists in the target category'));
				if (isDuplicateName) {
					toast.warning(message);
				} else {
					toast.error(message);
				}
			}
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			logger.error('Error saving categories:', msg);
			toast.error(msg || 'Failed to save configuration');
		} finally {
			isLoading = false;
		}
	}

	function handleSelectCategory(node: { id: string; nodeType: string }): void {
		if (node.nodeType !== 'category') return;
		// Toggle: same category clicked again  deselect; otherwise select (only one at a time)
		selectedCategoryId = selectedCategoryId === node.id ? null : node.id;
	}

	function handleClearCategorySelection(): void {
		selectedCategoryId = null;
	}

	let newCollectionHref = $derived(
		selectedCategoryId
			? `/config/collectionbuilder/new?parentId=${encodeURIComponent(selectedCategoryId)}`
			: `/config/collectionbuilder/new`
	);

	function setupNewCollection(): void {
		modeTransitionGuard.setMode('create');
		const parentId = selectedCategoryId ?? undefined;
		setCollectionValue({
			name: 'new',
			icon: '',
			description: '',
			status: 'unpublished',
			slug: '',
			fields: [],
			...(parentId && { parentId })
		});
	}

	/** Slugify name for path segment; ensure path is unique among currentConfig. */
	function uniquePathForCategory(name: string): string {
		const slug =
			name
				.trim()
				.toLowerCase()
				.replace(/\s+/g, '-')
				.replace(/[^a-z0-9-]/g, '') || 'category';
		const existingPaths = new SvelteSet(
			currentConfig.map((n) => (n.path ?? '').toLowerCase()).filter(Boolean)
		);
		let path = `/${slug}`;
		let n = 1;
		while (existingPaths.has(path.toLowerCase())) {
			path = `/${slug}-${n}`;
			n += 1;
		}
		return path;
	}

	let isCategoryModalOpen = $state(false);
	let editingCategory = $state<Partial<ContentNode> | undefined>(undefined);

	function modalAddCategory(existingCategory: Partial<ContentNode> | undefined = undefined): void {
		void loadModalCategory();
		editingCategory = existingCategory;
		isCategoryModalOpen = true;
	}

	function handleCategoryModalResult(
		response: CategoryModalResponse | boolean | { __categoryDeleted: true; categoryId: string }
	): void {
		// User cancelled
		if (!response || typeof response === 'boolean') {
			return;
		}

		// Deletion is staged by the modal; stage the cascade here too.
		if (typeof response === 'object' && '__categoryDeleted' in response) {
			stageDeletes(getDescendantIds(response.categoryId, currentConfig));
			return;
		}

		const form = response as CategoryModalResponse;
		const nameTrimmed = form.newCategoryName.trim();
		const icon = form.newCategoryIcon || 'mdi:folder-outline';

		if (editingCategory?._id) {
			// Edit existing category — staged as a rename (no immediate save).
			const updated = {
				...editingCategory,
				name: form.newCategoryName,
				icon,
				description: form.newCategoryDescription ?? (editingCategory as any)?.description ?? '',
				updatedAt: nowISODateString()
			} as ContentNode;

			currentConfig = currentConfig.map((node) =>
				node._id?.toString() === updated._id?.toString() ? updated : node
			);
			setDraftContentStructure(currentConfig);
			nodesToSave = {
				...nodesToSave,
				[updated._id?.toString() ?? '']: { type: 'rename', node: updated }
			};
			draftRevision++;
			toast.success(`Category "${nameTrimmed}" staged. Click Save to persist.`);
		} else {
			// Create new category — staged as a create (no immediate save).
			const newId = generateUUID() as unknown as DatabaseId;
			const path = uniquePathForCategory(form.newCategoryName);
			const newCategory: ContentNode = {
				_id: newId,
				name: form.newCategoryName,
				icon,
				path,
				order: currentConfig.length,
				translations: [],
				description: form.newCategoryDescription ?? '',
				updatedAt: nowISODateString(),
				createdAt: nowISODateString(),
				parentId: undefined,
				nodeType: 'category',
				source: 'builder'
			};

			currentConfig = [...currentConfig, newCategory];
			setDraftContentStructure(currentConfig);
			nodesToSave = {
				...nodesToSave,
				[newId.toString()]: { type: 'create', node: newCategory }
			};
			draftRevision++;
			toast.success(`Category "${nameTrimmed}" staged. Click Save to persist.`);
		}
	}

	async function modalQuickStart(): Promise<void> {
		const { default: ModalQuickStart } = await loadModalQuickStart();
		modalState.trigger(
			ModalQuickStart,
			{
				title: 'Quick-Start Templates',
				size: 'xl'
			},
			async (response: { presetId: string } | null) => {
				if (!response?.presetId) return;

				const { PRESET_METADATA } = await import('@src/services/setup/preset-meta');
				const preset = PRESET_METADATA.find((p) => p.id === response.presetId);
				if (!preset?.collections?.length) return;

				// Stage the preset (no server write) and preview its collections in
				// the board. The Save button is the single commit point.
				pendingPresetId = response.presetId;
				const now = nowISODateString();
				const preview: ContentNode[] = preset.collections.map((col, i) => ({
					_id: `preset:${col.name}` as unknown as DatabaseId,
					name: col.name,
					icon: col.icon,
					path: getSchemaPath({ name: col.name }),
					order: currentConfig.length + i,
					translations: [],
					description: col.description,
					nodeType: 'collection',
					source: 'builder',
					updatedAt: now,
					createdAt: now
				}));

				currentConfig = [...currentConfig, ...preview];
				setDraftContentStructure(currentConfig);
				treeVersion++;
				toast.success(
					`Template staged. Click Save to create ${preset.collections.length} collection(s).`
				);
			}
		);
	}

	async function modalIntrospectSchema(): Promise<void> {
		const { default: ModalSchemaIngestion } = await loadModalSchemaIngestion();
		modalState.trigger(
			ModalSchemaIngestion,
			{
				title: 'Schema Ingestion & Database Introspection',
				size: 'xl'
			},
			async (response: { schema: import('./schema-ingestion').ParsedSchemaResult } | null) => {
				if (!response || !response.schema) return;
				const { schema } = response;
				// Pre-populate collection in collection store
				setCollection({
					name: schema.name,
					slug: schema.slug,
					icon: schema.icon || 'bi:collection',
					status: 'unpublish',
					description: `Auto-generated from schema ingestion (${schema.fields.length} fields)`,
					fields: schema.fields.map((f, i) => ({
						id: i + 1,
						label: f.label,
						db_fieldName: f.db_fieldName,
						required: !!f.required,
						widget: {
							Name: f.widgetKey.charAt(0).toUpperCase() + f.widgetKey.slice(1),
							key: f.widgetKey,
							...f.defaults
						}
					}))
				} as any);
				toast.success(`Schema ingested: ${schema.name} (${schema.fields.length} fields)`);
				// slop:suppress — post-action redirect after schema-ingestion modal completes
				navigateSafely(newCollectionHref);
			}
		);
	}

	$effect(() => {
		untrack(() => {
			setRouteContext({ isCollectionBuilder: true });
		});
		return () => {
			untrack(() => {
				setRouteContext({ isCollectionBuilder: false });
			});
		};
	});
</script>

<AdminPageShell
	title={collection_pagetitle()}
	icon="mdi:database-cog-outline"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
	titleBorderless={true}
>
	{#snippet subtitle()}
		{#if
			pendingPresetId !== null ||
			pendingDuplicates.length > 0 ||
			Object.keys(nodesToSave).length > 0
		}
			<div
				class="inline-flex items-center gap-1.5 rounded-full border border-warning-500/30 bg-warning-500/10 px-3 py-1 text-xs font-medium text-warning-500 dark:text-warning-400"
				role="status"
				aria-live="polite"
				data-testid="unsaved-changes-warning"
			>
				<iconify-icon icon="mdi:alert-circle-outline" width="16" aria-hidden="true"></iconify-icon>
				<span>
					{builder_unsaved_changes_part1()}{' '}<strong>
						{builder_unsaved_changes_save()}
					</strong>{' '}
					{builder_unsaved_changes_part2()}
				</span>
			</div>
		{/if}
	{/snippet}

	{#if
		currentConfig.length > 0 ||
		pendingPresetId !== null ||
		pendingDuplicates.length > 0 ||
		Object.keys(nodesToSave).length > 0
	}
		<div class="flex min-h-0 flex-1 flex-col gap-2 sm:gap-4 pb-2">
			<div
				class="shrink-0 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:justify-center"
				in:fade={{ duration: 300 }}
			>
				<SystemTooltip
					title={builder_tip_quick_start()}
					role={null}
					tabindex={null}
					triggerClass="w-full sm:w-auto"
				>
					<Button
						onclick={() => modalQuickStart()}
						onpointerenter={() => void loadModalQuickStart()}
						onfocus={() => void loadModalQuickStart()}
						variant="warning"
						size="md"
						class="group w-full sm:w-auto justify-center gap-1.5 whitespace-nowrap px-2 sm:px-4 text-xs sm:text-sm"
						disabled={isLoading}
					>
						<iconify-icon
							icon="mdi:magic-staff"
							width="16"
							class="transition-transform group-hover:rotate-12 shrink-0"
						></iconify-icon>
						<span class="truncate">{builder_quick_start()}</span>
					</Button>
				</SystemTooltip>

				<SystemTooltip
					title={builder_tip_introspect()}
					role={null}
					tabindex={null}
					triggerClass="w-full sm:w-auto"
				>
					<Button
						onclick={() => modalIntrospectSchema()}
						onpointerenter={() => void loadModalSchemaIngestion()}
						onfocus={() => void loadModalSchemaIngestion()}
						variant="success"
						size="md"
						class="group w-full sm:w-auto justify-center gap-1.5 whitespace-nowrap px-2 sm:px-4 text-xs sm:text-sm"
						disabled={isLoading}
						data-testid="introspect-schema-button"
					>
						<iconify-icon
							icon="mdi:database-arrow-right"
							width="16"
							class="transition-transform group-hover:scale-110 shrink-0"
						></iconify-icon>
						<span class="truncate">{builder_introspect_ingest()}</span>
					</Button>
				</SystemTooltip>

				<SystemTooltip
					title={builder_tip_add_category()}
					role={null}
					tabindex={null}
					triggerClass="w-full sm:w-auto"
				>
					<Button
						onclick={() => modalAddCategory()}
						onpointerenter={() => void loadModalCategory()}
						onfocus={() => void loadModalCategory()}
						variant="tertiary"
						size="md"
						class="group w-full sm:w-auto justify-center gap-1.5 whitespace-nowrap px-2 sm:px-4 text-xs sm:text-sm"
						disabled={isLoading}
						data-testid="add-category-button"
					>
						<iconify-icon
							icon="mdi:folder-plus"
							width="16"
							class="transition-transform group-hover:scale-110 shrink-0"
						></iconify-icon>
						<span class="truncate">{collection_addcategory()}</span>
					</Button>
				</SystemTooltip>

				<SystemTooltip
					title={builder_tip_add_collection()}
					role={null}
					tabindex={null}
					triggerClass="w-full sm:w-auto"
				>
					<Button
						href={newCollectionHref}
						data-preload="hover"
						onclick={setupNewCollection}
						variant="error"
						size="md"
						class="group w-full sm:w-auto justify-center gap-1.5 whitespace-nowrap px-2 sm:px-4 text-xs sm:text-sm"
						disabled={isLoading}
						data-testid="add-collection-button"
						aria-keyshortcuts="Mod+N"
					>
						<iconify-icon
							icon="ic:round-plus"
							width="16"
							class="transition-transform group-hover:rotate-90 shrink-0"
						></iconify-icon>
						<span class="truncate">{collection_add()}</span>
					</Button>
				</SystemTooltip>

				{#if selectedCategoryId}
					<Button
						type="button"
						onclick={handleClearCategorySelection}
						variant="ghost"
						size="md"
						class="col-span-2 sm:col-span-1 flex items-center justify-center gap-1 text-(--admin-text-muted)"
						disabled={isLoading}
						aria-label={builder_clear_category_aria()}
					>
						<iconify-icon icon="mdi:close-circle-outline" width="18"></iconify-icon>
						<span>{builder_clear_selection()}</span>
					</Button>
				{/if}
			</div>

			<AdminCard class="flex min-h-0 flex-1 flex-col px-2 py-2.5 sm:p-6">
				<!-- Mobile: compact 1-line hint with tooltip; Desktop: full instructions -->
				<div
					class="mb-2 flex items-center justify-between gap-2 text-xs text-(--admin-text-muted) sm:hidden shrink-0"
				>
					<span class="truncate">{collection_description()}</span>
					<Tooltip
						title={`${stripHtml(builder_note_instant())} ${stripHtml(builder_note_layout())}`}
					>
						<button
							type="button"
							aria-label="Collection Builder instructions"
							class="flex size-7 max-sm:min-h-10 max-sm:min-w-10 shrink-0 items-center justify-center rounded border border-(--admin-border-default) bg-(--admin-bg-input) text-(--admin-text-muted)"
						>
							<iconify-icon
								icon="mdi:help-circle-outline"
								width="16"
								aria-hidden="true"
							></iconify-icon>
						</button>
					</Tooltip>
				</div>

				<div class="hidden sm:block shrink-0">
					<p class="text-center text-sm" role="note">
						{stripHtml(builder_note_instant())}<br />
						{stripHtml(builder_note_layout())}
					</p>
					<p class="mb-4 text-center text-sm text-tertiary-600 dark:text-primary-500">
						{collection_description()}
					</p>
				</div>

				<div
					data-testid="collection-builder-board"
					class="min-h-0 flex-1 overflow-y-auto pe-0.5 pb-1"
				>
					<div class="mx-auto w-full max-w-screen-2xl">
						<TreeViewBoard
							contentNodes={currentConfig}
							structureKey={treeVersion}
							onNodeUpdate={handleNodeUpdate}
							onEditCategory={modalAddCategory}
							onDeleteNode={handleDeleteNode}
							onDuplicateNode={handleDuplicateNode}
							{selectedCategoryId}
							onSelectCategory={handleSelectCategory}
						/>
					</div>
				</div>
			</AdminCard>
		</div>

		<StickyActions>
			<div class="flex w-full items-center justify-center sm:justify-end gap-2">
				<Button
					variant="primary"
					data-testid="save-structure-button"
					onclick={() => handleSave()}
					disabled={
						isLoading ||
						(pendingPresetId === null &&
							pendingDuplicates.length === 0 &&
							Object.keys(nodesToSave).length === 0)
					}
					title={
						pendingPresetId === null &&
						pendingDuplicates.length === 0 &&
						Object.keys(nodesToSave).length === 0
							? builder_tip_save_no_changes()
							: builder_tip_save_changes()
					}
					aria-keyshortcuts="mod+s"
					size="md"
					class="w-full sm:w-auto justify-center gap-1.5 px-4"
				>
					{#if isLoading}
						<iconify-icon icon="mdi:loading" width="18" class="animate-spin"></iconify-icon>
					{:else}
						<iconify-icon icon="mdi:content-save" width="18"></iconify-icon>
					{/if}
					<span>{button_save()}</span>
				</Button>
			</div>
		</StickyActions>
	{:else}
		<EmptyState
			onAddCollection={setupNewCollection}
			{newCollectionHref}
			onAddCategory={() => modalAddCategory()}
			onQuickStart={modalQuickStart}
		/>
	{/if}

	{#if isCategoryModalOpen}
		<svelte:boundary>
			{const { default: ModalCategory } = await loadModalCategory()}
			<ModalCategory
				bind:open={isCategoryModalOpen}
				existingCategory={editingCategory}
				onresult={handleCategoryModalResult}
			/>
		</svelte:boundary>
	{/if}

	<Slot name="collection_builder" />
</AdminPageShell>
