<!--
@file src/components/collections.svelte
@description
Tree navigation for content categories and collections.
Provides an organized interface for navigating hierarchical content structures.

@component
**Collections** – Hierarchical tree navigation for content orchestration.

### Features:
- **Hierarchical Tree**: Nested categories and collections with count badges.
- **Drag & Drop Reorder**: Optimistic visual reordering with sibling reindexing (fixes nested lookup + child sorting + collisions).
- **Search**: Debounced real-time search with clear functionality.
- **Validation**: Integrated widget validation warnings for schema health.
- **Navigation**: Click-based routing with expansion state persistence.
- **Responsive**: Compact and full sidebar modes support.
- **Filters**: Favorites toggle + tag-based filtering with "Clear filters" button.
-->

<script lang="ts">
	import { contentLanguage } from '@src/stores/locale-store.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import Loader from '@components/ui/loader.svelte';
	import Select from '@components/ui/select.svelte';
	import TreeView from '@components/ui/tree-view.svelte';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import type { ContentNode, Schema } from '@src/content/types';
	import { type StatusType, StatusTypes } from '@src/content/status';
	import {
		applyRemoteContentStructure,
		collections,
		setDraftContentStructure
	} from '@src/stores/collection-store.svelte.ts';
	import { modeTransitionGuard } from '@src/stores/mode-transition-guard.svelte';
	import { pinnedStore } from '@src/stores/collection-store.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { ui } from '@src/stores/ui-store.svelte.ts';
	import { widgets } from '@src/stores/widget-store.svelte.ts';
	import { debounce } from '@utils/debounce';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { logger } from '@utils/logger';
	import { collectionMetadata, getTagColor } from '@src/stores/collection-store.svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import type { Snippet } from 'svelte';
	import { goto, refreshAll } from '$app/navigation';
	import { browser } from '$app/env';
	import { page } from '$app/state';
	import {
		collections_add,
		collections_all_tags,
		collections_clear_filters,
		collections_clear_search,
		collections_favorites,
		collections_go_builder,
		collections_loading,
		collections_nav_aria,
		collections_none_found,
		collections_none_match,
		collections_reorder,
		collections_search,
		collections_search_aria
	} from '@src/paraglide/messages';

	interface ExtendedContentNode extends ContentNode {
		children?: ExtendedContentNode[];
		fileCount?: number;
		lastModified?: Date;
	}

	interface CollectionTreeNode {
		badge?: {
			count?: number;
			status?: StatusType;
			color?: string;
			visible?: boolean;
			icon?: string;
			title?: string;
		};
		children?: CollectionTreeNode[];
		depth: number;
		icon?: string;
		id: string;
		isExpanded: boolean;
		name: string;
		onClick: () => void;
		order: number;
		type?: 'category' | 'collection';
		path?: string;
		href?: string;
		preload?: 'hover' | 'viewport' | 'predict' | 'smart';
		actions?: Array<{
			icon: string;
			label: string;
			onClick: (node: unknown, event: MouseEvent) => void;
			colorClass?: string;
		}>;
	}

	// `layoutUser` first: a page load may shadow `user` with a slim permissions
	// payload, which would make every entry look anonymous to the tracker.
	const currentUser = $derived(page.data.layoutUser ?? page.data.user);
	const userId = $derived(currentUser?.id || currentUser?._id || 'guest');

	// Next-navigation hint computed server-side by the behavioral learner
	const predictedNextPath = $derived.by(() => {
		const raw = (page.data as { predictedNextPath?: string | null } | undefined)?.predictedNextPath;
		return raw && raw.length > 1 ? raw.replace(/\/+$/, '') : raw || '';
	});

	// Mutable state
	let search = $state('');
	let debouncedSearch = $state('');
	let isSearching = $state(false);
	let expandedNodes = new SvelteSet<string>();

	// Filter state
	let showOnlyFavorites = $state(false);
	let selectedTagFilter = $state('');
	/** Reorder mode — the pencil next to Favorites gates drag & drop. */
	let isReorderMode = $state(false);

	// Tag modal state
	let showTagModal = $state(false);
	let activeCollectionIdForTagging = $state('');
	let activeCollectionLabelForTagging = $state('');
	let currentTagsInput = $state('');

	let previousActiveElement = $state<HTMLElement | null>(null);

	// === Drag & Drop: reactive order overrides and flat node lookup map ===
	let orderOverrides = new SvelteMap<string, number>();
	let flatNodeMap = new Map<string, ExtendedContentNode>();
	let lastStructureOrderSignature = $state('');

	// Seed orderOverrides from persisted manifest order (survives restarts).
	// Seed ONCE and never clobber an id we already track: `page.data` changes on
	// every `invalidate("app:content")` (e.g. right after a save), and the manifest
	// can lag the DB — re-seeding it would stamp the pre-reorder order back over the
	// live one. The structure effect below keeps overrides aligned with DB truth.
	let hasSeededPersistedOrder = false;
	$effect(() => {
		const persisted = page.data.collectionOrder as Record<string, number> | undefined;
		if (hasSeededPersistedOrder) return;
		if (persisted && typeof persisted === 'object') {
			hasSeededPersistedOrder = true;
			for (const [id, order] of Object.entries(persisted)) {
				if (orderOverrides.has(id)) continue;
				orderOverrides.set(id, order);
			}
		}
	});

	$effect(() => {
		const nodes = collections.contentStructure ?? [];
		const signature = nodes
			.map((node) => `${node._id}:${node.parentId ?? ''}:${node.order ?? 0}`)
			.sort()
			.join('|');

		if (!signature || signature === lastStructureOrderSignature) return;
		lastStructureOrderSignature = signature;

		const liveIds = new Set(nodes.map((node) => String(node._id)));
		for (const id of orderOverrides.keys()) {
			if (!liveIds.has(id)) {
				orderOverrides.delete(id);
			}
		}

		for (const node of nodes) {
			const id = String(node._id);
			const order = node.order ?? 0;
			if (orderOverrides.has(id) && orderOverrides.get(id) !== order) {
				orderOverrides.set(id, order);
			}
		}
	});

	$effect(() => {
		if (showTagModal) {
			previousActiveElement = document.activeElement as HTMLElement;
			setTimeout(() => {
				const input = document.querySelector('input[aria-describedby="tags-help"]') as HTMLElement;
				if (input) input.focus();
			}, 50);
		} else if (previousActiveElement) {
			previousActiveElement.focus();
			previousActiveElement = null;
		}
	});

	function handleModalKeyDown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			showTagModal = false;
			return;
		}
		if (e.key === 'Tab') {
			const modal = document.querySelector('[role="dialog"]') as HTMLElement;
			if (!modal) return;
			const focusables = modal.querySelectorAll(
				'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
			);
			if (!focusables.length) return;
			const first = focusables[0] as HTMLElement;
			const last = focusables[focusables.length - 1] as HTMLElement;
			if (
				(e.shiftKey && document.activeElement === first) ||
				(!e.shiftKey && document.activeElement === last)
			) {
				(e.shiftKey ? last : first).focus();
				e.preventDefault();
			}
		}
	}

	$effect(() => {
		collectionMetadata.setUserId(userId);
	});

	// Compute all unique tags for filter dropdown
	const allTags = $derived(collectionMetadata.getAllUniqueTags());
	const tagFilterOptions = $derived(allTags.map((t) => ({ value: t, label: t })));

	function openTagEditor(collectionId: string, label: string) {
		activeCollectionIdForTagging = collectionId;
		activeCollectionLabelForTagging = label;
		currentTagsInput = collectionMetadata.getTags(collectionId).join(', ');
		showTagModal = true;
	}

	function saveTags() {
		const parsed = currentTagsInput
			.split(',')
			.map((t) => t.trim())
			.filter(Boolean);
		collectionMetadata.setTags(activeCollectionIdForTagging, parsed);
		showTagModal = false;
	}

	const updateDebounced = debounce.create((value: unknown) => {
		debouncedSearch = (value as string).toLowerCase().trim();
		isSearching = false;
	}, 300);

	$effect(() => {
		if (search) isSearching = true;
		updateDebounced(search);
	});

	// Derived UI & data
	let isFullSidebar = $derived(ui.state.leftSidebar === 'full');
	let currentLanguage = $derived(contentLanguage.value);
	let selectedId = $derived(collections.active?._id ?? null);
	let activeWidgetList = $derived(widgets.activeWidgets);
	// The store is hydrated by a client-only effect in `(app)/+layout.svelte`, so
	// the SSR pass and the hydration pass would otherwise render an empty tree for
	// one frame — the "no collections → pages" flash on every reload. Read the
	// root layout's `contentNodes` flat list from page data until the store has
	// data; once it does, the store stays authoritative for SSE/builder updates.
	const pageStructure = $derived.by(() => {
		const d = page.data as {
			contentNodes?: ContentNode[];
			contentStructure?: ContentNode[];
		};
		return (
			Array.isArray(d.contentNodes) && d.contentNodes.length > 0
				? d.contentNodes
				: (d.contentStructure ?? [])
		) as ContentNode[];
	});
	let structure = $derived(
		browser && collections.contentStructure.length > 0
			? collections.contentStructure
			: pageStructure
	);

	// === Main derived tree with override-aware sorting at every level ===
	function schemaHasInactiveWidgets(
		fields: Schema['fields'] | undefined,
		activeSet: ReadonlySet<string>
	): boolean {
		if (!fields?.length) return false;
		for (const field of fields as Array<{ widget?: string | { Name?: string } }>) {
			const widget = field?.widget;
			const name = typeof widget === 'string' ? widget : widget?.Name;
			if (name && !activeSet.has(name)) return true;
		}
		return false;
	}

	let treeNodes = $derived.by(() => {
		flatNodeMap.clear();
		const activeWidgetSet = new Set(activeWidgetList);

		const localCountCache = new SvelteMap<string, number>();

		function countCollections(node: ExtendedContentNode): number {
			const key = node._id;
			if (localCountCache.has(key)) return localCountCache.get(key)!;
			if (!node.children || node.nodeType !== 'category') {
				localCountCache.set(key, 0);
				return 0;
			}
			let total = 0;
			for (const c of node.children) {
				total += c.nodeType === 'collection' ? 1 : countCollections(c);
			}
			localCountCache.set(key, total);
			return total;
		}

		function getBadgeColor(status: StatusType | undefined = undefined) {
			const map: Record<StatusType, string> = {
				[StatusTypes.publish]: 'bg-tertiary-500 dark:bg-primary-500',
				[StatusTypes.draft]: 'bg-warning-500',
				[StatusTypes.archive]: 'bg-surface-500',
				[StatusTypes.schedule]: 'bg-tertiary-500 dark:bg-primary-500',
				[StatusTypes.clone]: 'bg-secondary-500',
				[StatusTypes.delete]: 'bg-error-500',
				[StatusTypes.unpublish]: 'bg-warning-400'
			};
			return status
				? (map[status] ?? 'bg-tertiary-500 dark:bg-primary-500')
				: 'bg-tertiary-500 dark:bg-primary-500';
		}

		// Effective order: override wins
		const getEffectiveOrder = (node: ExtendedContentNode) =>
			orderOverrides.get(node._id) ?? node.order ?? 0;

		/**
		 * Display label for a sidebar collection node.
		 *
		 * A collection that only exists as a physical table (no `content_nodes` row —
		 * e.g. a table discovered while visiting a config page) is projected by
		 * `collection-module.listSchemas`'s fallback as `name = collectionName`, i.e.
		 * the bare lower-case DB identifier (`notifications`) with no translations or
		 * icon. That fallback can win the merge tie in `refreshCollectionsCache`, so
		 * the tree rendered a raw table name. Humanise it here (consumer side) instead
		 * of leaking the identifier into the UI; real schemas keep their own name.
		 */
		function nodeLabel(node: ExtendedContentNode): string {
			const translated = node.translations?.find(
				(t) => t.languageTag === currentLanguage
			)?.translationName;
			if (translated) return translated;

			const name = String(node.name ?? '');
			const isPhysicalFallback =
				!node.icon && !node.translations?.length && /^[a-z0-9_-]+$/.test(name);
			if (!isPhysicalFallback) return name;

			return name
				.split(/[_-]+/)
				.filter(Boolean)
				.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
				.join(' ');
		}

		function mapToTreeNode(node: ExtendedContentNode, depth = 0): CollectionTreeNode {
			const label = nodeLabel(node);
			const isCategory = node.nodeType === 'category';
			// Selection is deliberately NOT baked into the tree: `treeNodes` is the keyed
			// list TreeView diffs, so reading `selectedId` here rebuilt every node object
			// on each navigation and forced the whole sidebar to re-render instead of
			// just repainting the newly selected row. TreeView applies selection per node
			// from its own `selectedId` prop.
			const isExpanded = expandedNodes.has(node._id);

			const hasInactiveWidgets =
				!isCategory && schemaHasInactiveWidgets(node.collectionDef?.fields, activeWidgetSet);

			let children: CollectionTreeNode[] | undefined;
			if (isCategory && node.children?.length) {
				// Override-aware sort for children (fixes child sorting bug)
				const sortedChildren = [...node.children].sort(
					(a, b) => getEffectiveOrder(a) - getEffectiveOrder(b)
				);
				children = sortedChildren.map((c) => mapToTreeNode(c, depth + 1));
			}

			let badge: CollectionTreeNode['badge'];
			if (isCategory) {
				badge = {
					count: countCollections(node),
					visible: true,
					color: getBadgeColor(node.collectionDef ? node.collectionDef.status : undefined)
				};
			} else if (hasInactiveWidgets) {
				badge = {
					visible: true,
					color: 'bg-warning-500',
					icon: 'mdi:alert-circle',
					title: 'This collection uses inactive widgets'
				};
			}

			const isPinned = pinnedStore.isPinned(node._id);
			const isFav = collectionMetadata.isFavorite(node._id);

			// Hover actions (pin / favorite / tags) are only available in reorder mode.
			const actions = !isReorderMode
				? []
				: [
						...(isCategory
							? []
							: [
									{
										icon: isPinned ? 'bi:pin-angle-fill' : 'bi:pin-angle',
										label: isPinned ? 'Unpin' : 'Pin Collection',
										colorClass: isPinned
											? 'text-tertiary-500 dark:text-primary-500'
											: 'text-surface-500',
										onClick: (_: unknown, e: MouseEvent) => {
											e.stopPropagation();
											pinnedStore.togglePin({
												id: node._id,
												name: label,
												type: 'collection',
												path: `/${currentLanguage}${node.path || `/${node._id}`}`,
												icon: node.icon || 'bi:collection'
											});
										}
									}
								]),
						{
							icon: isFav ? 'bi:star-fill' : 'bi:star',
							label: isFav ? 'Remove Favorite' : 'Add Favorite',
							colorClass: isFav ? 'text-warning-500' : 'text-surface-500',
							onClick: (_: unknown, e: MouseEvent) => {
								e.stopPropagation();
								collectionMetadata.toggleFavorite(node._id);
							}
						},
						{
							icon: 'bi:tag',
							label: 'Manage Tags',
							colorClass: 'text-surface-500 hover:text-tertiary-500 dark:text-primary-500',
							onClick: (_: unknown, e: MouseEvent) => {
								e.stopPropagation();
								openTagEditor(node._id, label);
							}
						}
					];

			const nodePath = isCategory ? undefined : `/${currentLanguage}${node.path || `/${node._id}`}`;
			const normalizedNodePath = nodePath
				? nodePath.length > 1
					? nodePath.replace(/\/+$/, '')
					: nodePath
				: '';
			const isPredicted = Boolean(predictedNextPath && normalizedNodePath === predictedNextPath);
			const preloadStrategy: 'hover' | 'smart' | undefined = isPredicted
				? 'smart'
				: nodePath
					? 'hover'
					: undefined;

			return {
				id: node._id,
				name: label,
				type: isCategory ? 'category' : 'collection',
				isExpanded,
				onClick: () => selectNode(node),
				children,
				icon: node.icon || (isCategory ? 'bi:folder' : 'bi:collection'),
				badge,
				path: nodePath,
				href: nodePath,
				preload: preloadStrategy,
				depth,
				order: getEffectiveOrder(node),
				actions
			};
		}

		function filterNode(node: ExtendedContentNode): ExtendedContentNode | null {
			const isFav = collectionMetadata.isFavorite(node._id);
			const nodeTags = collectionMetadata.getTags(node._id);
			const matchesTag = selectedTagFilter ? nodeTags.includes(selectedTagFilter) : true;

			if (node.nodeType === 'category') {
				const filtered = (node.children ?? [])
					.map(filterNode)
					.filter((n): n is ExtendedContentNode => n !== null);
				if (filtered.length) return { ...node, children: filtered };
				if (showOnlyFavorites && isFav) return { ...node, children: [] };
				if (selectedTagFilter && matchesTag) return { ...node, children: [] };
				if (!showOnlyFavorites && !selectedTagFilter) return { ...node, children: [] };
				return null;
			}
			if (showOnlyFavorites && !isFav) return null;
			if (selectedTagFilter && !matchesTag) return null;
			return node;
		}

		function buildTree(nodes: ExtendedContentNode[]): ExtendedContentNode[] {
			if (!nodes?.length) return [];
			const nodeMapLocal = new SvelteMap<string, ExtendedContentNode>();
			const roots: ExtendedContentNode[] = [];

			function gather(list: ExtendedContentNode[]) {
				for (const item of list) {
					const id = String(item._id);
					if (!nodeMapLocal.has(id)) {
						nodeMapLocal.set(id, { ...item, children: [] });
						if (item.children?.length) gather(item.children as ExtendedContentNode[]);
					}
				}
			}
			gather(nodes);

			nodeMapLocal.forEach((node) => {
				flatNodeMap.set(node._id, node); // populate flat map for drag & drop
				if (node.parentId) {
					const parent = nodeMapLocal.get(String(node.parentId));
					if (parent) {
						parent.children = parent.children || [];
						if (!parent.children.some((c) => String(c._id) === String(node._id))) {
							parent.children.push(node);
						}
					} else {
						roots.push(node);
					}
				} else {
					roots.push(node);
				}
			});
			return roots;
		}

		const nested = buildTree(structure as ExtendedContentNode[]);
		const filtered = nested.map(filterNode).filter((n): n is ExtendedContentNode => n !== null);

		// Top-level sort uses effective order
		const sorted = [...filtered].sort((a, b) => getEffectiveOrder(a) - getEffectiveOrder(b));
		return sorted.map((n) => mapToTreeNode(n));
	});

	// === Drag & Drop: sibling reorder + category reparent (inside) ===

	function isAncestorOf(ancestorId: string, nodeId: string): boolean {
		let current: ExtendedContentNode | undefined = flatNodeMap.get(nodeId);
		const seen = new Set<string>();
		while (current?.parentId) {
			const pid = String(current.parentId);
			if (pid === ancestorId) return true;
			if (seen.has(pid)) break;
			seen.add(pid);
			current = flatNodeMap.get(pid);
		}
		return false;
	}

	/**
	 * TreeView reports before | after | inside.
	 * - inside a **category** → reparent under that category
	 * - inside a **collection** is coerced to after (files are not folders)
	 * - before/after → sibling of target under the same parent
	 */
	function handleTreeReorder(
		draggedId: string,
		targetId: string,
		position: 'before' | 'after' | 'inside'
	) {
		if (draggedId === targetId) return;

		const structure = [...(collections.contentStructure ?? [])] as ExtendedContentNode[];
		const byId = new Map(structure.map((n) => [String(n._id), { ...n }]));
		const dragged = byId.get(draggedId);
		const target = byId.get(targetId);
		if (!dragged || !target) return;

		// Cycle guard
		if (position === 'inside' && (targetId === draggedId || isAncestorOf(draggedId, targetId))) {
			toast.warning('Cannot move a category into itself or its descendants.');
			return;
		}

		let intent = position;
		// Only categories accept children (folders); collections are "files"
		if (intent === 'inside' && target.nodeType !== 'category') {
			intent = 'after';
		}

		const oldParentId = dragged.parentId != null ? String(dragged.parentId) : null;
		const newParentId: string | null =
			intent === 'inside' ? targetId : target.parentId != null ? String(target.parentId) : null;

		const siblingsOf = (parentId: string | null) =>
			Array.from(byId.values())
				.filter((n) => {
					const p = n.parentId != null ? String(n.parentId) : null;
					return p === parentId && String(n._id) !== draggedId;
				})
				.sort((a, b) => {
					const oa = orderOverrides.get(String(a._id)) ?? a.order ?? 0;
					const ob = orderOverrides.get(String(b._id)) ?? b.order ?? 0;
					return oa - ob || String(a.name).localeCompare(String(b.name));
				});

		const destSiblings = siblingsOf(newParentId);
		let insertIndex = destSiblings.length;
		if (intent !== 'inside') {
			const ti = destSiblings.findIndex((n) => String(n._id) === targetId);
			insertIndex = ti < 0 ? destSiblings.length : intent === 'after' ? ti + 1 : ti;
		}

		dragged.parentId = (newParentId ?? undefined) as ExtendedContentNode['parentId'];
		const nextDest = [...destSiblings];
		nextDest.splice(insertIndex, 0, dragged);

		nextDest.forEach((n, i) => {
			n.order = i;
			orderOverrides.set(String(n._id), i);
			byId.set(String(n._id), n);
		});

		if (oldParentId !== newParentId) {
			siblingsOf(oldParentId).forEach((n, i) => {
				n.order = i;
				orderOverrides.set(String(n._id), i);
				byId.set(String(n._id), n);
			});
		}

		const nextStructure = Array.from(byId.values());
		setDraftContentStructure(nextStructure as ContentNode[]);

		void persistStructure(nextStructure);
		persistOrder();
	}

	let _structureTimer: ReturnType<typeof setTimeout> | undefined;
	/** Monotonic ticket: a late response from an older reorder must never overwrite a newer one. */
	let _structureRequestId = 0;
	function persistStructure(nodes: ExtendedContentNode[]) {
		clearTimeout(_structureTimer);
		const requestId = ++_structureRequestId;
		_structureTimer = setTimeout(async () => {
			const items = nodes.map((n) => ({
				id: String(n._id),
				parentId: n.parentId != null ? String(n.parentId) : null,
				order: orderOverrides.get(String(n._id)) ?? n.order ?? 0,
				path: n.path || String(n._id)
			}));
			try {
				const res = await fetch('/api/content-structure', {
					method: 'POST',
					headers: clientJsonHeaders(),
					body: JSON.stringify({
						action: 'reorderContentStructure',
						items
					})
				});
				if (!res.ok) {
					const body = await res.json().catch(() => ({}));
					throw new Error(body?.message || body?.error || `HTTP ${res.status}`);
				}
				const body = await res.json().catch(() => ({}));
				const updated = body?.data?.contentStructure ?? body?.contentStructure;
				// Stale-response guard: a newer reorder was issued while this was in flight.
				if (requestId !== _structureRequestId) return;
				if (Array.isArray(updated)) {
					applyRemoteContentStructure(updated);
				}
			} catch (err) {
				logger.error('[Collections] Structure reorder failed', err);
				toast.error('Failed to save hierarchy — try again or use Collection Builder');
			}
		}, 280);
	}

	let _persistTimer: ReturnType<typeof setTimeout>;
	function persistOrder() {
		clearTimeout(_persistTimer);
		_persistTimer = setTimeout(async () => {
			const order: Record<string, number> = {};
			orderOverrides.forEach((v, k) => {
				order[k] = v;
			});
			try {
				await fetch('/api/collections/reorder', {
					method: 'POST',
					headers: clientJsonHeaders(),
					body: JSON.stringify({ order })
				});
			} catch {
				/* non-critical display order */
			}
		}, 300);
	}

	function clearAllFilters() {
		search = '';
		debouncedSearch = '';
		isSearching = false;
		showOnlyFavorites = false;
		selectedTagFilter = '';
	}

	async function navigate(path: string, force = false): Promise<void> {
		if (page.url.pathname === path && !force) return;
		if (page.url.pathname === path) {
			await refreshAll();
			return;
		}
		// Plain navigation on purpose: the tree rows are preloaded on hover
		// (`data-sveltekit-preload-data` + `data-preload`), and forcing
		// `refreshAll: true` re-ran the whole layout load (user, plugins, user
		// count, structure, settings) on every collection click — throwing the
		// preloaded payload away. Server caches are invalidated by the mutations
		// themselves, so the preloaded data is already fresh.
		await goto(path);
	}

	function selectNode(node: ExtendedContentNode): void {
		if (node.nodeType === 'category') {
			if (expandedNodes.has(node._id)) expandedNodes.delete(node._id);
			else expandedNodes.add(node._id);
			return;
		}
		const same = selectedId === node._id;
		// Guarded: a dirty editor must reach its own leave guard (AUD-002).
		modeTransitionGuard.resetForNavigation();
		ui.wizard.shouldShowNextButton = true;

		document.dispatchEvent(
			new CustomEvent('clearEntryListCache', {
				detail: { resetState: true, reason: 'collection-switch' }
			})
		);

		navigate(`/${currentLanguage}${node.path || `/${node._id}`}`, same);
	}
</script>

<div class="mt-2 space-y-2 w-full" role="navigation" aria-label={collections_nav_aria()}>
	<!-- Filters Row (no section header — Favorites left, edit/reorder right) -->
	{#if isFullSidebar}
		<div class="flex items-center justify-between gap-2 px-1">
			<div class="flex min-w-0 flex-1 items-center gap-2">
				{#if allTags.length > 0}
					<!-- Takes the space left after Favorites and the reorder toggle (which keep
					     their natural size), so nothing overflows or overlaps in the sidebar -->
					<div class="relative min-w-0 flex-1">
						<Select
							bind:value={selectedTagFilter}
							options={tagFilterOptions}
							placeholder={collections_all_tags()}
							allowEmptySelection
							size="sm"
						/>
					</div>
				{/if}

				<!-- Icon-only 32px controls (same as the reorder toggle) so the tag filter
				     keeps a usable width in the narrow sidebar; names via tooltip + aria-label. -->
				{#if search || showOnlyFavorites || selectedTagFilter}
					<SystemTooltip title={collections_clear_filters()} role={null} tabindex={null}>
						<Button
							variant="outline"
							type="button"
							size="sm"
							onclick={clearAllFilters}
							aria-label={collections_clear_filters()}
							class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-transparent bg-surface-500/10 p-0! text-(--admin-text-muted) transition-all hover:bg-surface-500/20"
						>
							<iconify-icon icon="mdi:filter-remove-outline" width="16" aria-hidden="true"
							></iconify-icon>
						</Button>
					</SystemTooltip>
				{/if}

				<SystemTooltip title={collections_favorites()} role={null} tabindex={null}>
					<Button
						variant="outline"
						type="button"
						size="sm"
						onclick={() => (showOnlyFavorites = !showOnlyFavorites)}
						aria-label={collections_favorites()}
						aria-pressed={showOnlyFavorites}
						class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border p-0! transition-all {showOnlyFavorites
							? 'bg-warning-500/20 border-warning-500 text-warning-500'
							: 'bg-surface-500/10 border-transparent hover:bg-surface-500/20 text-(--admin-text-muted)'}"
					>
						<iconify-icon
							icon={showOnlyFavorites ? 'bi:star-fill' : 'bi:star'}
							width="14"
							aria-hidden="true"
						></iconify-icon>
					</Button>
				</SystemTooltip>
			</div>

			<SystemTooltip title={collections_reorder()} positioning={{ placement: 'right' }}>
				<Button
					variant="outline"
					type="button"
					size="sm"
					onclick={() => (isReorderMode = !isReorderMode)}
					aria-pressed={isReorderMode}
					aria-label={collections_reorder()}
					data-testid="collections-reorder-toggle"
					class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border p-0! transition-all {isReorderMode
						? 'bg-tertiary-500/20 border-tertiary-500 text-tertiary-600 dark:bg-primary-500/20 dark:border-primary-500 dark:text-primary-400'
						: 'bg-surface-500/10 border-transparent hover:bg-surface-500/20 text-(--admin-text-muted)'}"
				>
					<iconify-icon icon="mdi:pencil-outline" width="14"></iconify-icon>
				</Button>
			</SystemTooltip>
		</div>
	{/if}

	<!-- Search -->
	{#snippet searchIcon()}
		<iconify-icon icon="ic:outline-search" width="20" class="text-surface-400"></iconify-icon>
	{/snippet}

	{#snippet clearIcon()}
		{#if isSearching}
			<Loader variant="circle" width="size-2" height="size-2" />
		{:else if search}
			<Button
				variant="ghost"
				type="button"
				onclick={() => (search = '')}
				class="p-0.5 min-w-0 rounded-full hover:bg-surface-700"
				aria-label={collections_clear_search()}
			>
				<iconify-icon icon="ic:round-close" width="18"></iconify-icon>
			</Button>
		{/if}
	{/snippet}

	<!-- Search: a real, usable field in BOTH modes. The compact rail previously
	     exposed only an icon whose popover was clipped by the rail's
	     `overflow-y-auto` container (which also forces `overflow-x: auto`), so the
	     field was unreachable. The rail is narrow, so its field omits the 36px
	     pre/post slots to keep the text area usable; the full sidebar keeps the
	     search icon + clear affordances. -->
	<div class="relative w-full">
		<Input
			id="collections-search"
			type="search"
			bind:value={search}
			placeholder={collections_search()}
			pre={isFullSidebar ? (searchIcon as Snippet) : undefined}
			post={isFullSidebar ? (clearIcon as Snippet) : undefined}
			inputClass="w-full text-xs [&::-webkit-search-cancel-button]:hidden [&::-moz-search-clear-button]:hidden"
			aria-label={collections_search_aria()}
		/>
	</div>

	{#if !isFullSidebar}
		<div class="flex w-full flex-col items-stretch gap-2">
			<SystemTooltip title={collections_go_builder()} positioning={{ placement: 'right' }}>
				<a
					href="/config/collectionbuilder"
					aria-label={collections_go_builder()}
					class="flex h-9 w-full items-center justify-center rounded bg-primary-600/10 dark:bg-primary-500/20 text-primary-600 dark:text-primary-400 hover:bg-primary-500 hover:text-white transition-colors"
				>
					<iconify-icon icon="ic:round-add" width="18"></iconify-icon>
				</a>
			</SystemTooltip>
		</div>
	{/if}

	<!-- Tree: the TreeView component owns role="tree" (nesting trees is invalid ARIA).
	     When empty/loading, children are not treeitems, so no tree role here either. -->
	<div class="collections-list w-full">
		{#if treeNodes.length === 0}
			{#if !isFullSidebar}
				{#if !widgets.isLoaded}
					<div class="flex items-center justify-center py-3 text-surface-500">
						<div
							class="h-5 w-5 animate-spin rounded-full border-2 border-surface-500/30 border-t-tertiary-500"
						></div>
					</div>
				{/if}
			{:else}
				<div
					class="flex flex-col items-center justify-center gap-3 p-6 text-center text-surface-900 dark:text-white"
				>
					{#if !widgets.isLoaded}
						<div
							class="h-6 w-6 animate-spin rounded-full border-2 border-surface-500/30 border-t-tertiary-500"
						></div>
						<p class="text-xs text-(--admin-text-muted)">{collections_loading()}</p>
					{:else if search || showOnlyFavorites || selectedTagFilter}
						<iconify-icon icon="bi:search" width={28} class="text-surface-400"></iconify-icon>
						<p class="text-sm text-surface-900 dark:text-white">{collections_none_match()}</p>
						<Button variant="outline" type="button" size="sm" onclick={clearAllFilters}>
							{collections_clear_filters()}
						</Button>
					{:else}
						<iconify-icon
							icon="bi:collection"
							width={32}
							class="opacity-60 text-surface-400 dark:text-surface-400"
						></iconify-icon>
						<p class="text-sm font-semibold text-surface-900 dark:text-white">
							{collections_none_found()}
						</p>
						<a
							href="/config/collectionbuilder"
							class="inline-flex items-center gap-1.5 rounded-md bg-primary-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-primary-600 no-underline!"
						>
							<iconify-icon icon="ic:round-add" width="16"></iconify-icon>
							<span>{collections_add()}</span>
						</a>
					{/if}
				</div>
			{/if}
		{:else if !widgets.isLoaded}
			<div class="flex h-24 items-center justify-center">
				<div
					class="h-6 w-6 animate-spin rounded-full border-2 border-surface-500/30 border-t-tertiary-500"
				></div>
			</div>
		{:else}
			<TreeView
				nodes={treeNodes}
				{selectedId}
				compact={!isFullSidebar}
				search={debouncedSearch}
				iconColorClass="text-error-500"
				showBadges={true}
				allowDragDrop={isReorderMode}
				showActionsAlways={isReorderMode}
				onreorder={handleTreeReorder}
			/>
		{/if}
	</div>
</div>

<!-- Tag Modal -->
{#if showTagModal}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
		role="dialog"
		aria-modal="true"
		aria-labelledby="tag-modal-title"
		tabindex="-1"
		onkeydown={handleModalKeyDown}
	>
		<AdminCard
			class="w-full max-w-md p-6 bg-surface-500/10 dark:bg-surface-900 border border-(--admin-border-default) shadow-2xl relative"
		>
			<Button
				variant="ghost"
				type="button"
				onclick={() => (showTagModal = false)}
				class="absolute top-4 inset-e-4 p-0! min-w-0 rounded-full text-surface-500 hover:bg-surface-200 dark:hover:bg-surface-800"
			>
				<iconify-icon icon="bi:x" width="20"></iconify-icon>
			</Button>

			<h3 id="tag-modal-title" class="text-lg font-bold text-surface-900 dark:text-white mb-2">
				Manage Tags
			</h3>
			<p class="text-xs text-(--admin-text-muted) mb-4">
				Tags for <span class="font-semibold text-tertiary-500 dark:text-primary-500">
					{activeCollectionLabelForTagging}
				</span>
			</p>

			<div class="space-y-4">
				<Input
					bind:value={currentTagsInput}
					label="Tags"
					placeholder="e.g. news, blog, features"
					aria-describedby="tags-help"
				/>
				<span id="tags-help" class="text-[11px] text-surface-400 mt-1 block">
					Separate multiple tags with a comma.
				</span>

				{#if collectionMetadata.getTags(activeCollectionIdForTagging).length}
					<div class="flex flex-wrap gap-1.5 mt-3">
						{#each collectionMetadata.getTags(activeCollectionIdForTagging) as tag, i (i)}
							{@const color = getTagColor(tag)}
							<span
								class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium {color.bg} {color.text} border {color.border}"
							>
								{tag}
								<Button
									variant="ghost"
									size="sm"
									type="button"
									onclick={() => {
										collectionMetadata.removeTag(activeCollectionIdForTagging, tag);
										currentTagsInput = collectionMetadata
											.getTags(activeCollectionIdForTagging)
											.join(', ');
									}}
									class="rounded-full p-0.5 hover:text-error-500"
									aria-label="Remove tag {tag}"
								>
									&times;
								</Button>
							</span>
						{/each}
					</div>
				{/if}

				<div class="flex justify-end gap-2 mt-6">
					<Button variant="outline" type="button" onclick={() => (showTagModal = false)}>
						Cancel
					</Button>
					<Button variant="tertiary" type="button" onclick={saveTags}>Save</Button>
				</div>
			</div>
		</AdminCard>
	</div>
{/if}

<style>
	.collections-list {
		scrollbar-color: color-mix(in srgb, var(--color-primary-500) 30%, transparent) transparent;
		scrollbar-width: thin;
	}
	.collections-list::-webkit-scrollbar {
		width: 4px;
	}
	.collections-list::-webkit-scrollbar-thumb {
		background-color: color-mix(in srgb, var(--color-primary-500) 30%, transparent);
		border-radius: 2px;
	}
</style>
