<!--
@file src/routes/(app)/dashboard/+page.svelte
@component
**Dashboard page providing a user-friendly interface for managing system resources and system messages**

@example
<Dashboard />

### Props
- `data` {object} - Object containing user data

### Features
- Displays widgets for CPU usage, disk usage, memory usage, performance, user activity, and system messages
- Fully responsive grid with dynamic width and height resizing
- Drag-and-drop widget reordering
- Persistent widget configurations via systemPreferences with multiple layouts
- Layout switching (e.g., default, compact)
- Accessible widget addition, removal, and layout switching
- Lazy loading with Intersection Observer — Svelte modules load only when visible
- First-screen widgets are bundled eagerly so they are part of the SSR payload
- Picker metadata from server widget.json (no eager glob of every widget)
-->
<script module lang="ts">
	import type { Component } from 'svelte';

	/**
	 * First-paint widget packages: the free monitoring tiles (one grid column
	 * each), i.e. the default top row of the dashboard grid. Bundled eagerly in
	 * both server and client builds so SSR renders real widget tiles with no
	 * hydration mismatch or skeleton flash.
	 */
	const FIRST_SCREEN_MODULES = import.meta.glob<{ default: Component }>(
		[
			'./widgets/cpu/*.svelte',
			'./widgets/disk/*.svelte',
			'./widgets/memory/*.svelte',
			'./widgets/system-messages/*.svelte'
		],
		{ eager: true }
	);

	const firstScreenWidgets = new Map<string, Component>();
	for (const [path, module] of Object.entries(FIRST_SCREEN_MODULES)) {
		const match = /^\.\/widgets\/([^/]+)\/([^/]+)\.svelte$/.exec(path);
		if (match?.[1] && match[2] && module?.default) {
			firstScreenWidgets.set(`${match[1]}/${match[2]}`, module.default);
		}
	}

	function getFirstScreenWidget(folder: string, entryFile: string = 'index'): Component | null {
		return firstScreenWidgets.get(`${folder}/${entryFile}`) ?? null;
	}
</script>

<script lang="ts">
	import AdminCard from '@components/admin-card.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import Slot from '@src/components/system/slot.svelte';
	import AdminZone from '@src/components/system/admin-zone.svelte';
	import type {
		DashboardWidgetConfig,
		DropIndicator,
		WidgetMeta,
		WidgetSize
	} from '@src/content/types';
	import { browser } from '$app/env';
	import { onMount } from 'svelte';
	import { flip } from 'svelte/animate';
	import { SvelteMap } from 'svelte/reactivity';
	import type { Spec } from '@src/services/json-render/catalog';
	import type { PageData } from './$types';
	import type { DashboardWidgetPickerInfo } from './widget-runtime';

	import { systemPreferences } from './dashboard-preferences.svelte';
	import { themeStore } from '@src/stores/theme-store.svelte.ts';
	import { contentLanguage } from '@src/stores/locale-store.svelte';

	import { logger } from '@utils/logger';
	import { adminStagger, motionDuration } from '@utils/admin-transitions';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { generateUUID } from '@utils/native-utils';
	import { retryDynamicImport } from '@src/utils/retry-dynamic-import';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import Loader from '@components/ui/loader.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import Modal from '@components/ui/modal.svelte';
	import WidgetScope from './widget-scope.svelte';
	import {
		button_cancel,
		button_Collections,
		button_retry,
		dashboard_add_widget,
		dashboard_ai_connecting,
		dashboard_ai_generating_title,
		dashboard_ai_toggle,
		dashboard_apply_preset,
		dashboard_category_all,
		dashboard_category_content,
		dashboard_category_logs,
		dashboard_category_monitoring,
		dashboard_category_static,
		dashboard_density_compact,
		dashboard_density_normal,
		dashboard_density_toggle,
		dashboard_empty_desc,
		dashboard_empty_title,
		dashboard_grid_aria,
		dashboard_layout_presets,
		dashboard_license_all,
		dashboard_no_widgets,
		dashboard_preset_empty,
		dashboard_preset_replace_body,
		dashboard_preset_replace_title,
		dashboard_preset_save_failed,
		dashboard_presets_hint,
		dashboard_refresh_all,
		dashboard_remove_widget,
		dashboard_reset_widgets,
		dashboard_search_widgets,
		dashboard_search_widgets_ph,
		dashboard_title,
		dashboard_widget_failed_load,
		dashboard_widget_load_error,
		dashboard_widget_reorder_aria,
		widget_license_free,
		widget_license_freemium,
		widget_license_paid
	} from '@src/paraglide/messages';
	import { page } from '$app/state';
	import { dashboardEvents } from './widget-events.svelte';
	import { DASHBOARD_PRESETS, resolvePresetWidgets } from './widget-presets';
	import type { DashboardWidgetCategory, DashboardWidgetLicense } from './widget-contract';

	const { data }: { data: PageData } = $props();

	interface WidgetRegistryEntry {
		entryFile: string;
		description: string;
		folder: string;
		icon: string;
		license: DashboardWidgetLicense;
		category?: DashboardWidgetCategory;
		name: string;
		widgetMeta: WidgetMeta;
	}
	type WidgetRegistry = Record<string, WidgetRegistryEntry>;

	const MAX_COLUMNS = 4;
	const MAX_ROWS = 4;
	const HEADER_HEIGHT = 48;

	// Lazy chunk map — Vite splits each widget; nothing is fetched until a loader runs.
	// The four first-screen packages are already in the main chunk via FIRST_SCREEN_MODULES above;
	// excluding them here keeps one owner and avoids Rollup's
	// INEFFECTIVE_DYNAMIC_IMPORT warning (static + dynamic import of the same file).
	const widgetLoaders = import.meta.glob([
		'./widgets/*/*.svelte',
		'!./widgets/cpu/*.svelte',
		'!./widgets/disk/*.svelte',
		'!./widgets/memory/*.svelte',
		'!./widgets/system-messages/*.svelte'
	]);

	function pickerListToRegistry(widgets: DashboardWidgetPickerInfo[]): WidgetRegistry {
		const registry: WidgetRegistry = {};
		for (const widget of widgets) {
			registry[widget.folder] = {
				entryFile: widget.componentName || 'index',
				folder: widget.folder,
				name: widget.name,
				description: widget.description || '',
				icon: widget.icon,
				license: widget.license || 'free',
				category: widget.category || 'monitoring',
				widgetMeta: {
					component: widget.componentName,
					defaultSize: widget.defaultSize || { w: 1, h: 1 },
					description: widget.description,
					icon: widget.icon,
					id: widget.folder,
					label: widget.name,
					name: widget.name
				}
			};
		}
		return registry;
	}

	let mainContainerEl: HTMLElement | null = $state(null);
	let dropdownOpen = $state(false);
	let presetsOpen = $state(false);
	let searchQuery = $state('');
	let licenseFilter = $state<'all' | 'free' | 'freemium' | 'paid'>('all');
	let categoryFilter = $state<string>('all');
	let liveAnnouncement = $state<string>('');
	let presetConfirmOpen = $state(false);
	let pendingPresetId = $state<string | null>(null);
	let presetNotice = $state<string>('');
	const pendingPreset = $derived(
		DASHBOARD_PRESETS.find((preset) => preset.id === pendingPresetId) ?? null
	);

	function announce(msg: string) {
		liveAnnouncement = '';
		setTimeout(() => {
			liveAnnouncement = msg;
		}, 50);
	}

	async function applyPreset(presetId: string) {
		const preset = DASHBOARD_PRESETS.find((p) => p.id === presetId);
		if (!preset) return;
		const installedNames = new Set(Object.keys(widgetRegistry));
		const { widgets: newWidgets } = resolvePresetWidgets(preset, installedNames);

		presetsOpen = false;
		presetConfirmOpen = false;
		pendingPresetId = null;

		// An empty resolution means every package in the preset is gated for this
		// account (RBAC or plugin). Persisting `[]` would look like a successful no-op
		// and leave the dashboard untouched, so fail loudly instead.
		if (newWidgets.length === 0) {
			presetNotice = dashboard_preset_empty({ name: preset.name });
			announce(presetNotice);
			return;
		}

		try {
			await systemPreferences.updateWidgets(newWidgets);
		} catch (err) {
			logger.error('Failed to persist dashboard preset layout', err);
			presetNotice = dashboard_preset_save_failed();
			announce(presetNotice);
			return;
		}

		presetNotice = '';
		for (const w of newWidgets) {
			void loadWidgetComponent(w.id, w.component);
		}
		announce(`Applied ${preset.name} layout`);
	}

	/** One-click for an empty dashboard; confirm before replacing existing widgets. */
	function requestPreset(presetId: string) {
		if (!DASHBOARD_PRESETS.some((preset) => preset.id === presetId)) return;
		if (currentPreferences.length === 0) {
			applyPreset(presetId);
			return;
		}
		pendingPresetId = presetId;
		presetConfirmOpen = true;
	}
	const widgetRegistry = $derived(
		pickerListToRegistry((data.availableWidgets ?? []) as DashboardWidgetPickerInfo[])
	);

	/** Widgets each preset can materialise for this account's registry (0 ⇒ gated). */
	const presetAvailability = $derived.by(() => {
		const registryKeys = new Set(Object.keys(widgetRegistry));
		const counts = new Map<string, number>();
		for (const preset of DASHBOARD_PRESETS) {
			counts.set(preset.id, resolvePresetWidgets(preset, registryKeys).widgets.length);
		}
		return counts;
	});

	const categoryOptions = $derived.by(() => {
		const categories = new Set<string>();
		for (const info of Object.values(widgetRegistry)) {
			if (info.category) categories.add(info.category);
		}
		return ['all', ...[...categories].sort((a, b) => a.localeCompare(b))];
	});

	function categoryLabel(category: string): string {
		switch (category) {
			case 'all':
				return dashboard_category_all();
			case 'monitoring':
				return dashboard_category_monitoring();
			case 'content':
				return dashboard_category_content();
			case 'logs':
				return dashboard_category_logs();
			case 'static':
				return dashboard_category_static();
			default:
				return category.charAt(0).toUpperCase() + category.slice(1);
		}
	}

	// --- Hot-collections quick links (behavioral learner) ---
	const HOT_COLLECTIONS_CHIP_LIMIT = 8;

	interface CollectionNavNode {
		_id: string;
		children?: CollectionNavNode[];
		collectionDef?: { _id?: string; slug?: string };
		name: string;
		nodeType?: string;
		path?: string;
		slug?: string;
	}

	function flattenCollectionNodes(nodes: CollectionNavNode[] | undefined): CollectionNavNode[] {
		if (!nodes) return [];
		const flat: CollectionNavNode[] = [];
		const walk = (list: CollectionNavNode[]): void => {
			for (const node of list) {
				flat.push(node);
				if (node.children?.length) walk(node.children);
			}
		};
		walk(nodes);
		return flat;
	}

	function collectionNodeKeys(node: CollectionNavNode): string[] {
		const keys = new Set<string>();
		const add = (value: unknown): void => {
			const s =
				typeof value === 'string' && value
					? value
							.trim()
							.toLowerCase()
							.replace(/^\/+|\/+$/g, '')
					: '';
			if (s) keys.add(s);
		};
		add(node._id);
		add(node.slug);
		add(node.name);
		add(node.collectionDef?._id);
		add(node.collectionDef?.slug);
		add(node.path);
		return [...keys];
	}

	// Resolve the hottest collections (slug-like ids recorded by the learner) to
	// real collection nodes so chips can carry a label + list URL. Unmappable or
	// duplicate ids are skipped; nothing renders when there is no heat signal.
	const hotCollectionLinks = $derived.by(() => {
		const hot = data.hotCollections ?? [];
		if (hot.length === 0) return [];
		const contentStructure = (page.data as { contentStructure?: CollectionNavNode[] } | undefined)
			?.contentStructure;
		const byKey = new Map<string, CollectionNavNode>();
		for (const node of flattenCollectionNodes(contentStructure)) {
			for (const key of collectionNodeKeys(node)) {
				if (!byKey.has(key)) byKey.set(key, node);
			}
		}
		const chips: { href: string; id: string; label: string }[] = [];
		const seen = new Set<string>();
		const language = contentLanguage.value || 'en';
		for (const { id } of hot) {
			const node = byKey.get(String(id).toLowerCase());
			if (!node) continue;
			const nodeId = String(node._id);
			if (seen.has(nodeId)) continue;
			seen.add(nodeId);
			const listPath =
				node.path && node.path.startsWith('/') ? node.path : `/${node.path || node._id}`;
			chips.push({
				href: `/${language}${listPath}`,
				id: nodeId,
				label: node.name
			});
			if (chips.length >= HOT_COLLECTIONS_CHIP_LIMIT) break;
		}
		return chips;
	});

	let loadedWidgets = new SvelteMap<string, Component | null>();
	const inflightWidgetLoads = new Set<string>();
	const widgetObservers = new SvelteMap<string, IntersectionObserver>();

	let dragState: {
		item: DashboardWidgetConfig | null;
		element: HTMLElement | null;
		offset: { x: number; y: number };
		isActive: boolean;
		gridPosition?: { row: number; col: number };
	} = $state({
		item: null,
		element: null,
		offset: { x: 0, y: 0 },
		isActive: false
	});
	let dropIndicator: DropIndicator | null = $state(null);
	let gridDropIndicator: {
		row: number;
		col: number;
		width: number;
		height: number;
	} | null = $state(null);

	let aiDashboardSpec: Spec | null = $state(null);
	let aiLoading = $state(false);
	let GenerativeDashboardComp = $state<Component | null>(null);

	async function toggleAiMode() {
		if (aiDashboardSpec) {
			aiDashboardSpec = null;
			return;
		}

		aiLoading = true;
		try {
			if (!GenerativeDashboardComp) {
				const mod = await import('./generativedashboard.svelte');
				GenerativeDashboardComp = mod.default;
			}
			const response = await fetch('/api/ai/generate-layout', {
				method: 'POST',
				headers: clientJsonHeaders(),
				body: JSON.stringify({
					prompt:
						'Generate a professional system monitoring dashboard with a welcome header and a summary of active users.',
					contextRules:
						'Use VerticalLayout, HorizontalLayout, and Text widgets. Connect to mcp.sveltycms.com for live context if available.'
				})
			});

			const result = await response.json();
			if (result.spec) {
				aiDashboardSpec = result.spec;
				logger.info('AI Dashboard generated successfully via Knowledge Core.');
			} else {
				throw new Error(result.error || 'Failed to generate AI layout');
			}
		} catch (error) {
			logger.error('AI Dashboard Error:', error);
			aiDashboardSpec = {
				root: 'layout',
				elements: {
					layout: {
						type: 'VerticalLayout',
						elements: ['header', 'error']
					},
					header: {
						type: 'Control',
						scope: '#/properties/headerText',
						label: 'AI Connection Issue',
						options: {
							widget: 'Text',
							content:
								'I could not connect to the live Knowledge Core (mcp.sveltycms.com). Showing offline fallback.'
						}
					},
					error: {
						type: 'Control',
						scope: '#/properties/error',
						label: 'Status',
						options: {
							widget: 'Text',
							content: 'Local Ollama or Remote MCP might be unreachable.'
						}
					}
				}
			} as unknown as Spec;
		} finally {
			aiLoading = false;
		}
	}

	async function loadWidgetComponent(widgetId: string, componentName: string) {
		if (
			(loadedWidgets.has(widgetId) && loadedWidgets.get(widgetId) !== null) ||
			inflightWidgetLoads.has(widgetId)
		) {
			return;
		}

		inflightWidgetLoads.add(widgetId);
		try {
			const folder = componentName;
			const entryFile = widgetRegistry[folder]?.entryFile || 'index';

			// First-screen eager packages (cpu, disk, memory, system-messages) are statically bundled above.
			const firstScreen = getFirstScreenWidget(folder, entryFile);
			if (firstScreen) {
				loadedWidgets.set(widgetId, firstScreen);
				return;
			}

			const path = `./widgets/${folder}/${entryFile}.svelte`;
			const loader = widgetLoaders[path];
			if (!loader) {
				logger.error(`Failed to load widget: ${componentName} (no chunk at ${path})`);
				loadedWidgets.set(widgetId, null);
				return;
			}
			const module = (await retryDynamicImport(loader, {
				maxRetries: 2,
				baseDelayMs: 500,
				moduleId: path
			})) as { default: Component };
			loadedWidgets.set(widgetId, module.default);
		} catch (error) {
			logger.error(`Failed to load widget: ${componentName}`, error);
			loadedWidgets.set(widgetId, null);
		} finally {
			inflightWidgetLoads.delete(widgetId);
		}
	}

	function setupWidgetObserver(widgetId: string, componentName: string, firstScreen: boolean) {
		return (element: HTMLElement) => {
			// First-screen widgets are statically bundled and already in the SSR payload —
			// there is nothing left to observe.
			if (firstScreen) {
				return;
			}

			const observer = new IntersectionObserver(
				(entries) => {
					entries.forEach((entry) => {
						if (entry.isIntersecting && !loadedWidgets.has(widgetId)) {
							loadWidgetComponent(widgetId, componentName);
							observer.disconnect();
							widgetObservers.delete(widgetId);
						}
					});
				},
				{ rootMargin: '100px' }
			);

			observer.observe(element);
			widgetObservers.set(widgetId, observer);

			return () => {
				observer.disconnect();
				widgetObservers.delete(widgetId);
			};
		};
	}

	const currentPreferences = $derived(
		systemPreferences.hydratedFromServer
			? systemPreferences.preferences
			: (data.initialPreferences ?? systemPreferences.preferences ?? [])
	);
	const sortedPreferences = $derived(
		[...currentPreferences].sort(
			(a: DashboardWidgetConfig, b: DashboardWidgetConfig) => (a.order || 0) - (b.order || 0)
		)
	);
	const installedWidgetFolders = $derived(
		new Set(currentPreferences.map((item: DashboardWidgetConfig) => item.component))
	);
	const availableWidgets = $derived(
		Object.keys(widgetRegistry).filter((name) => !installedWidgetFolders.has(name))
	);
	const filteredWidgets = $derived(
		availableWidgets.filter((folder) => {
			const info = widgetRegistry[folder];
			const widgetLicense = info?.license || 'free';
			if (licenseFilter !== 'all' && widgetLicense !== licenseFilter) {
				return false;
			}
			if (categoryFilter !== 'all' && info?.category !== categoryFilter) {
				return false;
			}
			const query = searchQuery.toLowerCase();
			return (
				folder.toLowerCase().includes(query) || (info?.name ?? '').toLowerCase().includes(query)
			);
		})
	);

	const currentTheme: 'dark' | 'light' = $derived(themeStore.isDarkMode ? 'dark' : 'light');

	function findInsertionPosition(x: number, y: number): number {
		const gridContainer = mainContainerEl?.querySelector(
			'.responsive-dashboard-grid'
		) as HTMLElement;
		if (!gridContainer) {
			return currentPreferences.length;
		}

		const widgets = Array.from(
			gridContainer.querySelectorAll('.widget-container')
		) as HTMLElement[];
		const widgetPositions = widgets.map((el) => {
			const rect = el.getBoundingClientRect();
			const gridRect = gridContainer.getBoundingClientRect();
			return {
				id: el.dataset.widgetId,
				centerX: rect.left + rect.width / 2 - gridRect.left,
				centerY: rect.top + rect.height / 2 - gridRect.top,
				rect
			};
		});

		const relativeX = x - gridContainer.getBoundingClientRect().left;
		const relativeY = y - gridContainer.getBoundingClientRect().top;

		let insertIndex = 0;
		let minDistance = Number.POSITIVE_INFINITY;

		for (let i = 0; i <= widgetPositions.length; i++) {
			let targetY = 0;
			let targetX = 0;

			if (i === 0) {
				targetY = widgetPositions[0]?.centerY || 0;
				targetX = widgetPositions[0]?.centerX || 0;
			} else if (i === widgetPositions.length) {
				const lastWidget = widgetPositions.at(-1);
				targetY = lastWidget?.centerY || relativeY;
				targetX = lastWidget?.centerX || relativeX;
			} else {
				const prevWidget = widgetPositions[i - 1];
				const nextWidget = widgetPositions[i];
				targetY = (prevWidget.centerY + nextWidget.centerY) / 2;
				targetX = (prevWidget.centerX + nextWidget.centerX) / 2;
			}

			const distance = Math.sqrt((relativeX - targetX) ** 2 + (relativeY - targetY) ** 2);

			if (distance < minDistance) {
				minDistance = distance;
				insertIndex = i;
			}
		}

		return insertIndex;
	}

	function ensureWidgetOrder() {
		const widgets = [...currentPreferences];
		let needsUpdate = false;

		widgets.forEach((widget, index) => {
			if (typeof widget.order !== 'number') {
				widget.order = index;
				needsUpdate = true;
			}
		});

		widgets.sort((a, b) => (a.order || 0) - (b.order || 0));
		widgets.forEach((widget, index) => {
			if (widget.order !== index) {
				widget.order = index;
				needsUpdate = true;
			}
		});

		if (needsUpdate) {
			systemPreferences.updateWidgets(widgets);
		}
	}

	function addNewWidget(componentName: string) {
		const componentInfo = widgetRegistry[componentName];
		if (!componentInfo) {
			logger.error(
				`SveltyCMS: Widget component info for "${componentName}" not found in registry.`
			);
			return;
		}

		const defaultSize = componentInfo.widgetMeta?.defaultSize || { w: 1, h: 1 };

		const newItem: DashboardWidgetConfig = {
			id: `widget-${generateUUID()}`,
			component: componentName,
			label: componentInfo.name,
			icon: componentInfo.icon,
			size: defaultSize,
			settings: componentInfo.widgetMeta?.settings || {},
			order: currentPreferences.length
		};
		systemPreferences.updateWidget(newItem);
		void loadWidgetComponent(newItem.id, componentName);
		dropdownOpen = false;
		searchQuery = '';
	}

	function removeWidget(id: string) {
		systemPreferences.removeWidget(id);
		loadedWidgets.delete(id);
		inflightWidgetLoads.delete(id);
		const observer = widgetObservers.get(id);
		if (observer) {
			observer.disconnect();
			widgetObservers.delete(id);
		}
	}

	function resetAllWidgets() {
		systemPreferences.setPreferences([]);
		loadedWidgets.clear();
		inflightWidgetLoads.clear();
		widgetObservers.forEach((observer) => observer.disconnect());
		widgetObservers.clear();
	}

	function resizeWidget(widgetId: string, newSize: WidgetSize) {
		const item = currentPreferences.find((i: DashboardWidgetConfig) => i.id === widgetId);
		if (item) {
			const updatedSize = {
				w: Math.max(1, Math.min(MAX_COLUMNS, newSize.w)),
				h: Math.max(1, Math.min(MAX_ROWS, newSize.h))
			};
			systemPreferences.updateWidget({ ...item, size: updatedSize });
		}
	}

	function performDrop(widget: DashboardWidgetConfig, indicator: { targetIndex: number }) {
		const currentWidgets = [...currentPreferences];
		const currentIndex = currentWidgets.findIndex((w) => w.id === widget.id);

		if (currentIndex === -1) {
			return;
		}

		const [movedWidget] = currentWidgets.splice(currentIndex, 1);
		currentWidgets.splice(indicator.targetIndex, 0, movedWidget);

		const updatedWidgets = currentWidgets.map((w, index) => ({
			...w,
			order: index
		}));

		systemPreferences.updateWidgets(updatedWidgets);
		announce(`Moved ${widget.label || widget.component} to position ${indicator.targetIndex + 1}`);
	}
	const TOUCH_HOLD_MS = 200;
	const TOUCH_MOVE_CANCEL_PX = 10;
	let dragHoldTimer: ReturnType<typeof setTimeout> | null = null;

	function cancelPendingTouchDrag() {
		if (dragHoldTimer) {
			clearTimeout(dragHoldTimer);
			dragHoldTimer = null;
		}
	}

	function activateWidgetDrag(
		item: DashboardWidgetConfig,
		element: HTMLElement,
		clientX: number,
		clientY: number
	) {
		const rect = element.getBoundingClientRect();
		dragState = {
			item,
			element,
			offset: { x: clientX - rect.left, y: clientY - rect.top },
			isActive: true
		};

		element.style.opacity = '0.5';
		element.style.zIndex = '1000';
		const clone = element.cloneNode(true) as HTMLElement;
		clone.style.cssText = `position: fixed; left: ${rect.left}px; top: ${rect.top}px; width: ${rect.width}px; height: ${rect.height}px; pointer-events: none; transform: scale(1.02); box-shadow: 0 20px 40px rgba(0,0,0,0.15); margin: 0;`;
		document.body.appendChild(clone);
		dragState.element = clone;

		if (typeof navigator !== 'undefined' && navigator.vibrate) {
			navigator.vibrate(8);
		}

		document.addEventListener('pointermove', handleDragMove, { passive: true });
		document.addEventListener('pointerup', handleDragEnd, { once: true });
		document.addEventListener('pointercancel', handleDragEnd, { once: true });
	}

	function handleDragStart(
		event: MouseEvent | TouchEvent | PointerEvent,
		item: DashboardWidgetConfig,
		element: HTMLElement
	) {
		if (
			(event.target as HTMLElement).closest(
				'button, a, input, select, [role=button], .resize-handles, [data-direction]'
			)
		) {
			return;
		}

		const coords = 'touches' in event ? event.touches[0] : event;
		const rect = element.getBoundingClientRect();

		if (coords.clientY - rect.top > HEADER_HEIGHT) {
			return;
		}

		const pointerType =
			'pointerType' in event ? event.pointerType : 'touches' in event ? 'touch' : 'mouse';
		if (pointerType === 'touch' || pointerType === 'pen') {
			cancelPendingTouchDrag();
			const startX = coords.clientX;
			const startY = coords.clientY;

			const onHoldMove = (moveEvent: PointerEvent) => {
				if (
					Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > TOUCH_MOVE_CANCEL_PX
				) {
					cleanupHoldListeners();
					cancelPendingTouchDrag();
				}
			};
			const onHoldCancel = () => {
				cleanupHoldListeners();
				cancelPendingTouchDrag();
			};
			const cleanupHoldListeners = () => {
				document.removeEventListener('pointermove', onHoldMove);
				document.removeEventListener('pointerup', onHoldCancel);
				document.removeEventListener('pointercancel', onHoldCancel);
			};

			document.addEventListener('pointermove', onHoldMove, { passive: true });
			document.addEventListener('pointerup', onHoldCancel, { once: true });
			document.addEventListener('pointercancel', onHoldCancel, { once: true });

			dragHoldTimer = setTimeout(() => {
				dragHoldTimer = null;
				cleanupHoldListeners();
				activateWidgetDrag(item, element, startX, startY);
			}, TOUCH_HOLD_MS);
			return;
		}

		event.preventDefault();
		activateWidgetDrag(item, element, coords.clientX, coords.clientY);
	}

	function handleDragMove(event: PointerEvent) {
		if (!(dragState.isActive && dragState.element)) {
			return;
		}

		const coords = event;
		dragState.element.style.left = `${coords.clientX - dragState.offset.x}px`;
		dragState.element.style.top = `${coords.clientY - dragState.offset.y}px`;

		const insertionIndex = findInsertionPosition(coords.clientX, coords.clientY);

		if (dragState.item) {
			const currentIndex = currentPreferences.findIndex(
				(p: DashboardWidgetConfig) => p.id === dragState.item?.id
			);
			if (
				currentIndex !== -1 &&
				insertionIndex !== currentIndex &&
				insertionIndex !== currentIndex + 1
			) {
				dropIndicator = {
					show: true,
					position: insertionIndex,
					targetIndex: insertionIndex > currentIndex ? insertionIndex - 1 : insertionIndex
				};
			} else {
				dropIndicator = null;
			}
		}

		gridDropIndicator = null;
	}

	function handleDragEnd() {
		cancelPendingTouchDrag();
		if (!dragState.isActive) {
			return;
		}

		const dragId = dragState.item?.id;
		const originalElement = (
			dragId ? mainContainerEl?.querySelector(`[data-widget-id="${CSS.escape(dragId)}"]`) : null
		) as HTMLElement | null | undefined;
		if (originalElement) {
			originalElement.style.opacity = '';
			originalElement.style.zIndex = '';
		}

		if (dragState.element) {
			document.body.removeChild(dragState.element);
		}

		if (dropIndicator && dragState.item && dropIndicator.targetIndex !== undefined) {
			performDrop(dragState.item, { targetIndex: dropIndicator.targetIndex });
		}

		dragState = {
			item: null,
			element: null,
			offset: { x: 0, y: 0 },
			isActive: false
		};
		dropIndicator = null;
		gridDropIndicator = null;

		document.removeEventListener('pointermove', handleDragMove);
		document.removeEventListener('pointerup', handleDragEnd);
		document.removeEventListener('pointercancel', handleDragEnd);
	}

	function handleWidgetKeydown(event: KeyboardEvent, item: DashboardWidgetConfig) {
		if (event.shiftKey) {
			const nextSize = { ...item.size };
			if (event.key === 'ArrowRight') nextSize.w = Math.min(MAX_COLUMNS, item.size.w + 1);
			else if (event.key === 'ArrowLeft') nextSize.w = Math.max(1, item.size.w - 1);
			else if (event.key === 'ArrowDown') nextSize.h = Math.min(MAX_ROWS, item.size.h + 1);
			else if (event.key === 'ArrowUp') nextSize.h = Math.max(1, item.size.h - 1);
			else return;

			event.preventDefault();
			if (nextSize.w !== item.size.w || nextSize.h !== item.size.h) {
				resizeWidget(item.id, nextSize);
				announce(`Resized ${item.label || item.component} to ${nextSize.w} by ${nextSize.h}`);
			}
			return;
		}

		const currentWidgets = [...currentPreferences];
		const currentIndex = currentWidgets.findIndex((w) => w.id === item.id);

		if (currentIndex === -1) {
			return;
		}

		let targetIndex = currentIndex;

		if (event.ctrlKey || event.metaKey) {
			if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
				event.preventDefault();
				targetIndex = Math.max(0, currentIndex - 1);
			} else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
				event.preventDefault();
				targetIndex = Math.min(currentWidgets.length - 1, currentIndex + 1);
			}
		}

		if (targetIndex !== currentIndex) {
			const [movedWidget] = currentWidgets.splice(currentIndex, 1);
			currentWidgets.splice(targetIndex, 0, movedWidget);

			const updatedWidgets = currentWidgets.map((w, index) => ({
				...w,
				order: index
			}));

			systemPreferences.updateWidgets(updatedWidgets);
			announce(
				`Moved ${item.label || item.component} to position ${targetIndex + 1} of ${currentWidgets.length}`
			);

			setTimeout(() => {
				const el = document.querySelector(
					`[data-widget-id="${CSS.escape(item.id)}"]`
				) as HTMLElement | null;
				el?.focus();
			}, 50);
		}
	}

	onMount(() => {
		dashboardEvents.init();
		if (browser && Array.isArray(data.initialPreferences)) {
			systemPreferences.hydrate(data.initialPreferences);
		} else if (!systemPreferences.hydratedFromServer) {
			void systemPreferences.loadPreferences();
		}
		ensureWidgetOrder();

		const handleClickAway = (e: MouseEvent) => {
			const target = e.target as HTMLElement | null;
			if (!target) return;

			// A click inside an open surface belongs to that surface.
			if (target.closest('[role="menu"]')) return;

			// A trigger owns exactly one menu: it opens its own and dismisses the
			// other. Keying on the declared owner (not on a testid list) is what
			// keeps every trigger — including the empty-state button — working.
			const owner = target.closest<HTMLElement>('[data-dashboard-menu]');
			if (owner) {
				const menu = owner.dataset.dashboardMenu;
				if (menu !== 'widget') dropdownOpen = false;
				if (menu !== 'presets') presetsOpen = false;
				return;
			}

			dropdownOpen = false;
			presetsOpen = false;
		};
		document.addEventListener('click', handleClickAway);

		return () => {
			document.removeEventListener('click', handleClickAway);
			widgetObservers.forEach((observer) => observer.disconnect());
			widgetObservers.clear();
		};
	});
</script>

{#snippet widgetSkeleton()}
	<div class="widget-placeholder h-full p-4">
		<Loader variant="card" height="h-full" ariaLabel="Loading widget" />
	</div>
{/snippet}

{#snippet widgetLoadError(item: DashboardWidgetConfig)}
	<AdminCard class="flex h-full flex-col items-center justify-center p-4">
		<iconify-icon icon="mdi:alert-circle" width={48} class="mb-2 text-error-500"></iconify-icon>
		<h3 class="h4 mb-2">{dashboard_widget_load_error()}</h3>
		<p class="text-sm">
			{dashboard_widget_failed_load({ component: item.component })}
		</p>
		<div class="mt-4 flex flex-wrap items-center justify-center gap-2">
			<Button
				variant="outline"
				size="sm"
				onclick={() => {
					loadedWidgets.delete(item.id);
					inflightWidgetLoads.delete(item.id);
					void loadWidgetComponent(item.id, item.component);
				}}
			>
				{button_retry()}
			</Button>
			<Button variant="error" onclick={() => removeWidget(item.id)} size="sm">
				{dashboard_remove_widget()}
			</Button>
		</div>
	</AdminCard>
{/snippet}

{#snippet widgetTile(Widget: Component, item: DashboardWidgetConfig)}
	{const widgetInfo = $derived(widgetRegistry[item.component])}
	{const requirement = $derived(data.widgetRequirements?.[item.component])}
	<WidgetScope
		config={item}
		tenantId={data.tenantId}
		userId={data.pageData?.user?.id}
		isAdmin={data.pageData?.isAdmin}
		role={data.pageData?.user?.role}
		permissions={data.pageData?.user?.permissions}
		requiresPermission={requirement?.requiresPermission}
		requiresAdmin={requirement?.requiresAdmin}
		license={widgetInfo?.license}
	>
		<Widget
			config={item}
			label={item.label}
			icon={item.icon}
			widgetId={item.id}
			size={item.size}
			license={widgetInfo?.license ?? 'free'}
			settings={item.settings || {}}
			onRemove={() => removeWidget(item.id)}
			onSizeChange={(newSize: WidgetSize) => resizeWidget(item.id, newSize)}
			onSettingsChange={(newSettings: Record<string, unknown>) => {
				const customLabel =
					typeof newSettings.customLabel === 'string' ? newSettings.customLabel : item.label;
				// Read the latest copy: the size may have been persisted by the same save.
				const latest = currentPreferences.find((w) => w.id === item.id) ?? item;
				const mergedSettings = { ...(latest.settings ?? {}), ...newSettings };
				systemPreferences.updateWidget({
					...latest,
					settings: mergedSettings,
					label: customLabel
				});
			}}
			theme={currentTheme}
			currentUser={data.pageData?.user}
		/>
	</WidgetScope>
{/snippet}

<AdminPageShell
	title={dashboard_title()}
	icon="bi:bar-chart-line"
	showBackButton={true}
	backUrl="/config"
>
	{#snippet actions()}
		<div class="flex flex-wrap items-center gap-2" data-testid="dashboard-toolbar">
			<!-- Presets Menu -->
			<div class="relative">
				<Tooltip title={dashboard_layout_presets()} positioning={{ placement: 'bottom' }}>
					<Button
						variant="outline"
						onclick={() => (presetsOpen = !presetsOpen)}
						aria-label={dashboard_layout_presets()}
						aria-haspopup="true"
						aria-expanded={presetsOpen}
						data-dashboard-menu="presets"
						data-testid="dashboard-presets-btn"
						class="w-10 p-0! min-w-0"
					>
						<iconify-icon icon="mdi:palette-swatch-outline" width={20}></iconify-icon>
					</Button>
				</Tooltip>
				{#if presetsOpen}
					<div
						class="presets-dropdown absolute inset-s-0 inset-e-auto z-30 mt-2 w-72 max-w-[calc(100vw-1.5rem)] rounded-(--admin-radius-card) border border-(--admin-border-default) bg-(--admin-bg-card,var(--color-surface-50)) p-1.5 shadow-2xl dark:border-surface-500/40 dark:bg-surface-900"
						role="menu"
						data-testid="dashboard-presets-menu"
					>
						<div
							class="px-2.5 py-1.5 text-xs font-semibold uppercase tracking-wider text-(--admin-text-muted)"
						>
							{dashboard_layout_presets()}
						</div>
						{#each DASHBOARD_PRESETS as preset (preset.id)}
							{const presetCount = $derived(presetAvailability.get(preset.id) ?? 0)}
							<Button
								variant="ghost"
								role="menuitem"
								class="h-auto! w-full items-start justify-start gap-2.5 px-2.5! py-2! text-start text-xs! font-normal!"
								onclick={() => requestPreset(preset.id)}
							>
								<iconify-icon
									icon={preset.icon}
									width={20}
									class="mt-0.5 shrink-0 text-tertiary-500 dark:text-primary-500"
								></iconify-icon>
								<div class="min-w-0 flex-1">
									<div class="font-semibold text-(--admin-text-body)">{preset.name}</div>
									<div class="truncate text-[11px] text-(--admin-text-muted)">
										{#if presetCount === 0}
											{dashboard_preset_empty({ name: preset.name })}
										{:else}
											{preset.description}
										{/if}
									</div>
								</div>
							</Button>
						{/each}
					</div>
				{/if}
			</div>

			<!-- Refresh All -->
			<Tooltip title={dashboard_refresh_all()} positioning={{ placement: 'bottom' }}>
				<Button
					variant="outline"
					onclick={() => dashboardEvents.triggerRefreshAll()}
					aria-label={dashboard_refresh_all()}
					data-testid="dashboard-refresh-all"
					class="w-10 p-0! min-w-0"
					disabled={dashboardEvents.isRefreshingAll}
				>
					<iconify-icon
						icon="mdi:refresh"
						width={20}
						class={dashboardEvents.isRefreshingAll
							? 'animate-spin text-tertiary-500 dark:text-primary-500'
							: ''}
					></iconify-icon>
				</Button>
			</Tooltip>

			<!-- Density Toggle -->
			<Tooltip
				title={dashboardEvents.density === 'compact'
					? dashboard_density_normal()
					: dashboard_density_compact()}
				positioning={{ placement: 'bottom' }}
			>
				<Button
					variant="outline"
					onclick={() =>
						dashboardEvents.setDensity(
							dashboardEvents.density === 'compact' ? 'normal' : 'compact'
						)}
					aria-label={dashboard_density_toggle()}
					data-testid="dashboard-density-toggle"
					class="w-10 p-0! min-w-0"
				>
					<iconify-icon
						icon={dashboardEvents.density === 'compact'
							? 'mdi:view-compact-outline'
							: 'mdi:view-agenda-outline'}
						width={20}
					></iconify-icon>
				</Button>
			</Tooltip>

			<Tooltip title={dashboard_ai_toggle()} positioning={{ placement: 'bottom' }}>
				<Button
					variant="outline"
					onclick={toggleAiMode}
					aria-label={dashboard_ai_toggle()}
					data-testid="dashboard-ai-toggle"
					class="w-10 p-0! min-w-0"
				>
					<iconify-icon
						icon="mdi:robot-outline"
						width={20}
						class={aiDashboardSpec ? 'text-tertiary-500 dark:text-primary-500' : ''}
					></iconify-icon>
				</Button>
			</Tooltip>

			{#if currentPreferences.length > 0}
				<Tooltip title={dashboard_reset_widgets()} positioning={{ placement: 'bottom' }}>
					<Button
						variant="outline"
						onclick={resetAllWidgets}
						aria-label={dashboard_reset_widgets()}
						data-testid="dashboard-reset-widgets"
						class="w-10 p-0! min-w-0"
					>
						<iconify-icon icon="mdi:delete-sweep-outline" width={20}></iconify-icon>
					</Button>
				</Tooltip>
			{/if}

			<div class="relative">
				{#if availableWidgets.length > 0}
					<Button
						variant="primary"
						onclick={() => (dropdownOpen = !dropdownOpen)}
						aria-haspopup="true"
						aria-expanded={dropdownOpen}
						aria-label={dashboard_add_widget()}
						data-dashboard-menu="widget"
						data-testid="dashboard-add-widget"
					>
						<iconify-icon icon="mdi:plus" width={18} class="me-2"></iconify-icon>
						{dashboard_add_widget()}
					</Button>
				{/if}
				{#if dropdownOpen}
					<div
						class="widget-dropdown inset-e-0 z-30 mt-2 w-84 max-w-[calc(100vw-1.5rem)] sm:absolute sm:w-96 max-sm:inset-s-0 rounded-(--admin-radius-card) border bg-(--admin-bg-card,var(--color-surface-50)) shadow-2xl dark:border-surface-500/40 dark:bg-surface-900"
						role="menu"
						data-testid="dashboard-widget-menu"
					>
						<div class="p-2 border-b border-surface-500/20">
							<Input
								type="search"
								bind:value={searchQuery}
								placeholder={dashboard_search_widgets_ph()}
								aria-label={dashboard_search_widgets()}
								data-testid="dashboard-widget-search"
								class="w-full"
							/>
						</div>
						<!-- Categories Filter Bar -->
						<div
							class="flex items-center gap-1 border-b border-surface-500/20 px-2 py-1.5 text-xs overflow-x-auto"
							role="group"
						>
							{#each categoryOptions as cat (cat)}
								<Button
									variant="transparent"
									aria-pressed={categoryFilter === cat}
									class="min-h-6! h-auto! shrink-0 px-2.5! py-1! text-xs! font-medium {categoryFilter ===
									cat
										? 'bg-tertiary-500/20! text-tertiary-600 dark:bg-primary-500/20! dark:text-primary-400 font-semibold'
										: 'text-(--admin-text-muted) hover:bg-surface-500/10'}"
									onclick={() => (categoryFilter = cat)}
								>
									{categoryLabel(cat)}
								</Button>
							{/each}
						</div>
						<!-- License Filter Bar -->
						<div class="flex items-center gap-1 border-b border-surface-500/20 px-2 py-1.5 text-xs">
							{#each [{ id: 'all', label: dashboard_license_all() }, { id: 'free', label: widget_license_free() }, { id: 'freemium', label: widget_license_freemium() }, { id: 'paid', label: widget_license_paid() }] as tab (tab.id)}
								<Button
									variant="transparent"
									aria-pressed={licenseFilter === tab.id}
									class="min-h-6! h-auto! px-2.5! py-1! text-xs! font-medium {licenseFilter ===
									tab.id
										? 'bg-tertiary-500/20! text-tertiary-600 dark:bg-primary-500/20! dark:text-primary-400 font-semibold'
										: 'text-(--admin-text-muted) hover:bg-surface-500/10'}"
									onclick={() => (licenseFilter = tab.id as typeof licenseFilter)}
								>
									{tab.label}
								</Button>
							{/each}
						</div>
						<div class="max-h-64 overflow-y-auto py-1">
							{#each filteredWidgets as widgetName (widgetName)}
								{const widgetInfo = $derived(widgetRegistry[widgetName])}
								<Button
									variant="ghost"
									class="w-full justify-start gap-2 px-4 py-2 hover:bg-primary-500/10 dark:hover:bg-primary-900/20"
									onclick={() => addNewWidget(widgetName)}
									title={widgetInfo?.description}
									role="menuitem"
								>
									{#if widgetInfo?.icon}
										<iconify-icon
											icon={widgetInfo.icon}
											width="20"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
									{:else}
										<iconify-icon
											icon="mdi:view-dashboard"
											width={20}
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
									{/if}
									<div class="flex min-w-0 flex-1 flex-col text-start">
										<div class="flex items-center gap-1.5">
											<span class="truncate font-medium">{widgetInfo?.name || widgetName}</span>
											{#if widgetInfo?.license === 'freemium'}
												<Badge
													variant="secondary"
													size="sm"
													class="text-[9px] px-1.5 py-0 leading-tight"
												>
													{widget_license_freemium()}
												</Badge>
											{:else if widgetInfo?.license === 'paid'}
												<Badge
													variant="primary"
													size="sm"
													class="text-[9px] px-1.5 py-0 leading-tight"
												>
													{widget_license_paid()}
												</Badge>
											{:else}
												<Badge
													variant="surface"
													size="sm"
													class="text-[9px] px-1.5 py-0 leading-tight"
												>
													{widget_license_free()}
												</Badge>
											{/if}
										</div>
										{#if widgetInfo?.description}
											<span class="truncate text-[11px] text-(--admin-text-muted)">
												{widgetInfo.description}
											</span>
										{/if}
									</div>
								</Button>
							{:else}
								<div class="px-4 py-2 text-sm text-(--admin-text-muted)">
									{dashboard_no_widgets()}
								</div>
							{/each}
						</div>
					</div>
				{/if}
			</div>
		</div>
	{/snippet}

	<div
		bind:this={mainContainerEl}
		class="relative m-0 w-full p-0"
		style="touch-action: pan-y;"
		data-testid="dashboard-main"
	>
		{#if presetNotice}
			<div
				class="mx-1 mt-2 flex items-start gap-2 rounded-(--admin-radius-card) border border-error-500/40 bg-error-500/10 px-3 py-2 text-sm text-error-500 dark:border-error-500/50"
				role="alert"
				data-testid="dashboard-preset-notice"
			>
				<iconify-icon icon="mdi:alert-circle-outline" width={18} class="mt-0.5 shrink-0"
				></iconify-icon>
				<span>{presetNotice}</span>
			</div>
		{/if}
		<section class="w-full px-1 py-4" data-testid="dashboard-grid-section">
			{#if hotCollectionLinks.length > 0}
				<div class="w-full px-1 pb-1" data-testid="dashboard-hot-collections">
					<span class="text-[10px] font-bold uppercase tracking-wider text-(--admin-text-muted)">
						{button_Collections()}
					</span>
					<div class="mt-1.5 flex flex-wrap items-center gap-1.5">
						{#each hotCollectionLinks as link (link.id)}
							<a
								href={link.href}
								data-preload="hover"
								class="inline-flex items-center gap-1.5 rounded-full border border-surface-500/30 bg-surface-500/10 px-3 py-1 text-xs font-semibold text-(--admin-text-muted) no-underline transition-colors hover:border-tertiary-500/40 hover:text-tertiary-500 focus-visible:ring-2 focus-visible:ring-tertiary-500 dark:border-surface-500/40 dark:text-(--admin-text-muted) dark:hover:border-primary-500/40 dark:hover:text-primary-500"
							>
								<span class="truncate">{link.label}</span>
							</a>
						{/each}
					</div>
				</div>
			{/if}
			{#if aiLoading}
				<AdminCard
					class="flex flex-col items-center justify-center border border-surface-500/30 py-20 dark:border-surface-500/40"
				>
					<Loader
						variant="circle"
						width="size-16"
						height="size-16"
						ariaLabel="Generating AI dashboard"
					/>
					<p class="mt-4 text-lg font-bold text-tertiary-500 dark:text-primary-500">
						{dashboard_ai_generating_title()}
					</p>
					<p class="text-sm text-(--admin-text-muted)">{dashboard_ai_connecting()}</p>
				</AdminCard>
			{:else if aiDashboardSpec && GenerativeDashboardComp}
				<GenerativeDashboardComp spec={aiDashboardSpec} />
			{:else if sortedPreferences.length > 0}
				<div
					class="responsive-dashboard-grid"
					role="list"
					data-testid="dashboard-widget-grid"
					aria-label={dashboard_grid_aria()}
					style:--dashboard-row-height={dashboardEvents.density === 'compact' ? '120px' : '160px'}
				>
					{#if gridDropIndicator}
						<div
							class="pointer-events-none absolute z-30 rounded border-2 border-dashed border-tertiary-500 dark:border-primary-500 bg-tertiary-500 dark:bg-primary-500/20"
							style:grid-column="span {gridDropIndicator.width}"
							style:grid-row="span {gridDropIndicator.height}"
							style:grid-column-start={gridDropIndicator.col + 1}
							style:grid-row-start={gridDropIndicator.row + 1}
						></div>
					{/if}

					{#each sortedPreferences as item, i (item.id)}
						{const widgetName = $derived(item.label || item.component)}
						{const WidgetComponent = $derived(loadedWidgets.get(item.id))}
						{const FirstScreenWidget = $derived(
							getFirstScreenWidget(item.component, widgetRegistry[item.component]?.entryFile)
						)}
						<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
						<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
						<div
							role="listitem"
							aria-label={dashboard_widget_reorder_aria({ name: widgetName })}
							tabindex="0"
							class="widget-container group relative select-none rounded transition-all duration-300 focus:ring-2 focus:ring-primary-500 focus:outline-none"
							data-widget-id={item.id}
							data-widget-order={item.order ?? 0}
							data-testid="dashboard-widget"
							style:--w={item.size.w}
							style:--h={item.size.h}
							style:touch-action="manipulation"
							style:min-height="{item.size.h *
								(dashboardEvents.density === 'compact' ? 120 : 160)}px"
							style:height="100%"
							style:overflow="hidden"
							animate:flip={{ duration: motionDuration(150) }}
							in:adminStagger={{ index: i, rise: 0 }}
							onpointerdown={(event) => handleDragStart(event, item, event.currentTarget)}
							onkeydown={(event) => handleWidgetKeydown(event, item)}
							{@attach setupWidgetObserver(item.id, item.component, FirstScreenWidget !== null)}
						>
							<svelte:boundary>
								{#snippet failed(_error, reset)}
									<AdminCard class="flex h-full flex-col items-center justify-center p-4">
										<iconify-icon icon="mdi:alert-circle" width={48} class="mb-2 text-error-500"
										></iconify-icon>
										<h3 class="h4 mb-2">{dashboard_widget_load_error()}</h3>
										<p class="text-sm">
											{dashboard_widget_failed_load({ component: item.component })}
										</p>
										<div class="mt-4 flex flex-wrap items-center justify-center gap-2">
											<Button variant="outline" size="sm" onclick={() => reset()}>
												{button_retry()}
											</Button>
											<Button variant="error" size="sm" onclick={() => removeWidget(item.id)}>
												{dashboard_remove_widget()}
											</Button>
										</div>
									</AdminCard>
								{/snippet}
								{#if WidgetComponent === null && !FirstScreenWidget}
									{@render widgetLoadError(item)}
								{:else if WidgetComponent}
									{@render widgetTile(WidgetComponent, item)}
								{:else if FirstScreenWidget}
									{@render widgetTile(FirstScreenWidget, item)}
								{:else}
									{@render widgetSkeleton()}
								{/if}
							</svelte:boundary>
							{#if dropIndicator}
								{const currentIndex = $derived(
									sortedPreferences.findIndex((p: DashboardWidgetConfig) => p.id === item.id)
								)}
								{const isDropTarget = $derived(dropIndicator.targetIndex === currentIndex)}
								{#if isDropTarget}
									<div
										class="pointer-events-none absolute inset-x-0 top-0 z-20 h-1 bg-tertiary-500 dark:bg-primary-500"
										style:transform="translateY(-50%)"
									></div>
								{/if}
							{/if}
						</div>
					{/each}
				</div>
			{:else}
				<div
					class="mx-auto flex min-h-[60vh] w-full flex-col items-center justify-center text-center px-4 py-12"
					data-testid="dashboard-empty-state"
				>
					<div class="flex max-w-lg flex-col items-center">
						<iconify-icon
							icon="mdi:view-dashboard"
							width={80}
							class="mb-6 text-tertiary-500 drop-shadow-lg dark:text-primary-500"
						></iconify-icon>
						<p class="mb-2 text-2xl font-bold text-tertiary-500 dark:text-primary-500">
							{dashboard_empty_title()}
						</p>
						<p class="mb-6 text-base text-(--admin-text-muted)">
							{dashboard_empty_desc()}
						</p>
						<Button
							variant="outline"
							onclick={() => (dropdownOpen = true)}
							aria-haspopup="true"
							aria-expanded={dropdownOpen}
							data-dashboard-menu="widget"
							data-testid="dashboard-add-first-widget"
							class="mb-8 rounded-full bg-tertiary-500 px-6 py-3 text-lg font-semibold text-white shadow-lg dark:bg-primary-500 dark:text-surface-950"
						>
							<iconify-icon icon="mdi:plus" width={22} class="me-2"></iconify-icon>
							{dashboard_add_widget()}
						</Button>

						<!-- Quick Preset Template Cards -->
						<div class="w-full border-t border-(--admin-border-default) pt-6">
							<span
								class="mb-3 block text-xs font-semibold uppercase tracking-wider text-(--admin-text-muted)"
							>
								{dashboard_presets_hint()}
							</span>
							<div class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
								{#each DASHBOARD_PRESETS.slice(0, 3) as preset (preset.id)}
									<Button
										variant="transparent"
										class="h-auto! w-full flex-col items-center gap-1! rounded border border-(--admin-border-default) bg-(--admin-bg-card)! p-3! text-center font-normal! transition-all hover:border-tertiary-500/50 hover:shadow-md dark:hover:border-primary-500/50"
										onclick={() => requestPreset(preset.id)}
									>
										<iconify-icon
											icon={preset.icon}
											width={28}
											class="mb-1.5 text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										<span class="text-xs font-bold text-(--admin-text-body)">{preset.name}</span>
										<span class="mt-0.5 line-clamp-2 text-[10px] text-(--admin-text-muted)">
											{preset.description}
										</span>
									</Button>
								{/each}
							</div>
						</div>
					</div>
				</div>
			{/if}

			<!-- Screen reader live announcement region -->
			<div class="sr-only" aria-live="polite" aria-atomic="true">
				{liveAnnouncement}
			</div>

			<section class="w-full px-4 mb-8" data-testid="dashboard-plugin-slot">
				<Slot name="dashboard" /><AdminZone zone="dashboard" />
			</section>
		</section>
	</div>

	<!-- Preset replacement confirmation (kept outside the grid so it never remounts a tile) -->
	<Modal
		bind:open={presetConfirmOpen}
		title={dashboard_preset_replace_title()}
		size="sm"
		color="surface"
		onclose={() => (pendingPresetId = null)}
	>
		<p class="text-sm text-(--admin-text-body)">
			{dashboard_preset_replace_body()}
		</p>
		{#if pendingPreset}
			<p class="mt-2 text-xs text-(--admin-text-muted)">
				{pendingPreset.name} — {pendingPreset.description}
			</p>
		{/if}
		{#snippet footer()}
			<div class="flex items-center justify-end gap-2">
				<Button variant="ghost" onclick={() => (presetConfirmOpen = false)}>
					{button_cancel()}
				</Button>
				<Button variant="primary" onclick={() => pendingPreset && applyPreset(pendingPreset.id)}>
					{dashboard_apply_preset()}
				</Button>
			</div>
		{/snippet}
	</Modal>
</AdminPageShell>

<style>
	.responsive-dashboard-grid {
		--grid-cols: 4;
		position: relative;
		display: grid;
		grid-template-columns: repeat(var(--grid-cols), minmax(0, 1fr));
		grid-auto-rows: var(--dashboard-row-height, 160px);
		grid-auto-flow: row dense;
		gap: 1rem;
	}

	.widget-container {
		min-width: 0;
		grid-column: span min(var(--w, 1), var(--grid-cols, 4));
		grid-row: span var(--h, 1);
		transition:
			grid-column 180ms cubic-bezier(0.22, 0.9, 0.24, 1),
			grid-row 180ms cubic-bezier(0.22, 0.9, 0.24, 1);
	}

	@media (max-width: 1023px) {
		.responsive-dashboard-grid {
			--grid-cols: 2;
		}
	}

	@media (max-width: 767px) {
		.responsive-dashboard-grid {
			--grid-cols: 1;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.widget-container {
			transition: none;
		}
	}
</style>
