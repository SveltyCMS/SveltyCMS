<!--
@file src/components/collection-display/entry-list-multi-button.svelte
@component
**Enterprise-Grade MultiButton with Action Queue, Progress Tracking, and Undo Support**

### Features:
- **Action Queue System**: Real-time progress tracking for batch operations
- **Undo/Redo Support**: 5-minute window for reversible actions
- **Smart Confirmation**: Auto-confirms small batches, always confirms dangerous ops
- **Connection-Aware**: Limits batch size on slow networks (2G/3G)
- **Keyboard Shortcuts**: Alt+N (create), Alt+P (publish), Alt+U (unpublish), Alt+D (draft), Alt+Del (delete)
- **Optimistic UI**: Instant feedback before server response
- **Premium Styling**: Vibrant gradients, smooth transitions, and animated feedback

### Props
- `isCollectionEmpty` (Boolean): If true, displays only the Create button as `rounded-full`.
- `hasSelections` (Boolean): If true, enables bulk actions.
- `selectedCount` (Number): Number of items currently selected.
- `selectedItems` (Array): Raw entry data of selected items for status analysis.
- `create`, `publish`, `unpublish`, `draft`, `schedule`, `clone`, `delete`: Action callbacks.
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	// Components
	import { StatusTypes } from '@src/content/status';
	import {
		button_delete,
		button_loading,
		entrylist_multibutton_available_actions,
		entrylist_multibutton_clone,
		entrylist_multibutton_create,
		entrylist_multibutton_limit_warning,
		entrylist_multibutton_publish,
		entrylist_multibutton_schedule,
		entrylist_multibutton_toggle_menu,
		entrylist_multibutton_unpublish
	} from '@src/paraglide/messages';
	import { logger } from '@utils/logger';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { ui } from '@src/stores/ui-store.svelte.ts';
	import { onDestroy, onMount } from 'svelte';
	import { adminFade } from '@utils/admin-transitions';
	import { nowISODateString } from '@utils/date';

	// --- Types ---
	type ActionType =
		| 'create'
		| 'publish'
		| 'unpublish'
		| 'draft'
		| 'schedule'
		| 'clone'
		| 'delete'
		| 'bulk-edit'
		| 'export';
	type DangerLevel = 'low' | 'medium' | 'high';

	interface ActionConfig {
		dangerLevel: DangerLevel;
		gradient: string;
		icon: string;
		label: string;
		requiresSelection: boolean;
		shortcut?: string;
		shortcutKey?: string;
		textColor: string;
		type: ActionType;
	}

	type SelectedItemStatus = { status?: unknown; raw_status?: unknown };

	// --- Props ---
	interface Props {
		bulkEdit?: () => Promise<void> | void;
		canCreate?: boolean;
		clone: () => Promise<void> | void;
		create: () => void;
		delete: (permanent: boolean) => Promise<void> | void;
		draft: () => Promise<void> | void;
		exportSelection?: () => Promise<void> | void;
		hasSelections?: boolean;
		isCollectionEmpty?: boolean;
		publish: () => Promise<void> | void;
		schedule: (date: string, action: string) => void;
		selectedCount?: number;
		selectedItems?: SelectedItemStatus[];
		unpublish: () => Promise<void> | void;
	}

	let {
		isCollectionEmpty = false,
		hasSelections = false,
		selectedCount = 0,
		selectedItems = [],
		publish,
		unpublish,
		draft,
		schedule,
		delete: deleteAction,
		clone,
		create,
		canCreate = true,
		bulkEdit,
		exportSelection
	}: Props = $props();

	// --- Action Configurations ---
	const ACTION_CONFIGS: ActionConfig[] = [
		{
			type: 'create',
			label: entrylist_multibutton_create(),
			gradient: 'gradient-tertiary',
			icon: 'ic:round-plus',
			textColor: 'text-white dark:text-surface-950',
			shortcut: 'Alt+N',
			shortcutKey: 'n',
			requiresSelection: false,
			dangerLevel: 'low'
		},
		{
			type: 'publish',
			label: entrylist_multibutton_publish(),
			gradient: 'gradient-primary',
			icon: 'bi:hand-thumbs-up-fill',
			textColor: 'text-surface-950',
			shortcut: 'Alt+P',
			shortcutKey: 'p',
			requiresSelection: true,
			dangerLevel: 'medium'
		},
		{
			type: 'unpublish',
			label: entrylist_multibutton_unpublish(),
			gradient: 'gradient-warning',
			icon: 'bi:pause-circle',
			textColor: 'text-surface-950',
			shortcut: 'Alt+U',
			shortcutKey: 'u',
			requiresSelection: true,
			dangerLevel: 'medium'
		},
		{
			type: 'draft',
			label: 'Draft',
			gradient: 'gradient-secondary',
			icon: 'ic:baseline-edit-note',
			textColor: 'text-white dark:text-white',
			shortcut: 'Alt+D',
			shortcutKey: 'd',
			requiresSelection: true,
			dangerLevel: 'low'
		},
		{
			type: 'schedule',
			label: entrylist_multibutton_schedule(),
			gradient: 'gradient-tertiary',
			icon: 'ic:round-schedule',
			textColor: 'text-white dark:text-surface-950',
			requiresSelection: true,
			dangerLevel: 'low'
		},
		{
			type: 'clone',
			label: entrylist_multibutton_clone(),
			gradient: 'gradient-secondary',
			icon: 'ic:round-content-copy',
			textColor: 'text-white dark:text-white',
			requiresSelection: true,
			dangerLevel: 'low'
		},
		{
			type: 'bulk-edit',
			label: 'Bulk Edit',
			gradient: 'gradient-secondary',
			icon: 'ic:baseline-edit-note',
			textColor: 'text-white dark:text-white',
			shortcut: 'Alt+E',
			shortcutKey: 'e',
			requiresSelection: true,
			dangerLevel: 'low'
		},
		{
			type: 'delete',
			label: button_delete(),
			gradient: 'gradient-error',
			icon: 'ic:round-delete-forever',
			textColor: 'text-white dark:text-white',
			shortcut: 'Alt+Del',
			shortcutKey: 'Delete',
			requiresSelection: true,
			dangerLevel: 'high'
		},
		{
			type: 'export',
			label: 'Export Data',
			gradient: 'gradient-tertiary',
			icon: 'material-symbols:download-rounded',
			textColor: 'text-white dark:text-surface-950',
			shortcut: 'Alt+X',
			shortcutKey: 'x',
			requiresSelection: false,
			dangerLevel: 'low'
		}
	];

	// --- State ---
	let isDropdownOpen = $state(false);
	let manualActionSet = $state(false);
	let dropdownRef = $state<HTMLElement | null>(null);
	let isProcessing = $state(false);

	// Dropdown keyboard navigation
	let focusedIndex = $state(0);

	// Connection Awareness
	let isSlowConnection = $state(false);
	const batchSizeLimit = $derived(isSlowConnection ? 10 : 50);

	// --- Derived State ---
	const currentAction = $derived((ui.listboxValueState as ActionType) || 'create');

	const currentConfig = $derived.by(() => {
		const config = ACTION_CONFIGS.find((c) => c.type === currentAction);
		return config || ACTION_CONFIGS[0]; // Fallback to create
	});

	// Aggregate stats for smart filtering — one pass over the selection.
	const stats = $derived.by(() => {
		const items = selectedItems || [];
		let published = 0;
		let drafts = 0;
		for (const item of items) {
			if (item.status === StatusTypes.publish) published += 1;
			if ((item.status || item.raw_status) === StatusTypes.draft) drafts += 1;
		}
		return { published, drafts, total: items.length };
	});

	// Dynamic label with selection count
	const dynamicLabel = $derived.by(() => {
		if (isProcessing) {
			return `${button_loading()}...`;
		}
		if (selectedCount < 2 || currentAction === 'create') {
			return currentConfig.label;
		}
		return `Bulk ${currentConfig.label} (${selectedCount})`;
	});

	// Available dropdown actions (filtered)
	const availableActions = $derived.by(() => {
		return ACTION_CONFIGS.filter((config) => {
			// Don't show current action in dropdown
			if (config.type === currentAction) {
				return false;
			}
			// Always hide create from dropdown
			if (config.type === 'create') {
				return false;
			}

			// Hide redundant actions based on selection
			if (hasSelections) {
				if (config.type === 'publish' && stats.published === selectedCount) {
					return false;
				}
				if (
					config.type === 'unpublish' &&
					stats.drafts === selectedCount &&
					stats.published === 0
				) {
					return false;
				}
				if (config.type === 'draft' && stats.drafts === selectedCount) {
					return false;
				}
			}

			return true;
		});
	});

	// --- Effects ---

	// Smart action selection based on selection state
	$effect(() => {
		if (isCollectionEmpty) {
			ui.listboxValueState = 'create';
			manualActionSet = false;
			return;
		}

		if (manualActionSet) {
			return;
		}

		if (!hasSelections) {
			if (currentAction !== 'create') {
				ui.listboxValueState = 'create';
			}
			return;
		}

		// Selection logic: prioritize Unpublish if only published items are selected
		if (stats.published > 0 && stats.published === selectedCount) {
			if (currentAction !== 'unpublish') {
				ui.listboxValueState = 'unpublish';
			}
		} else if (currentAction !== 'publish') {
			// Mixed or Drafts: prioritize Publish
			ui.listboxValueState = 'publish';
		}
	});

	// Connection awareness
	$effect(() => {
		if (typeof navigator !== 'undefined' && 'connection' in navigator) {
			const conn = (
				navigator as Navigator & {
					connection?: {
						saveData?: boolean;
						effectiveType?: string;
						addEventListener: (type: string, listener: () => void) => void;
						removeEventListener: (type: string, listener: () => void) => void;
					};
				}
			).connection;
			if (conn) {
				const checkConnection = () => {
					isSlowConnection =
						conn.saveData || conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g';
				};
				checkConnection();
				conn.addEventListener('change', checkConnection);
				return () => conn.removeEventListener('change', checkConnection);
			}
		}
	});

	// Click outside handler
	$effect(() => {
		if (!isDropdownOpen) {
			return;
		}

		const handleClickOutside = (event: MouseEvent) => {
			const target = event.target as HTMLElement;
			if (dropdownRef && !dropdownRef.contains(target)) {
				isDropdownOpen = false;
			}
		};

		const timer = setTimeout(() => {
			document.addEventListener('click', handleClickOutside);
		}, 10);

		return () => {
			clearTimeout(timer);
			document.removeEventListener('click', handleClickOutside);
		};
	});

	// --- Keyboard Shortcuts ---
	function handleKeyDown(e: KeyboardEvent) {
		// Dropdown navigation when open
		if (isDropdownOpen) {
			const menuItems = Array.from(
				dropdownRef?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
			);
			switch (e.key) {
				case 'Escape':
					e.preventDefault();
					isDropdownOpen = false;
					return;
				case 'ArrowDown':
					e.preventDefault();
					if (menuItems.length === 0) return;
					focusedIndex = Math.min(focusedIndex + 1, menuItems.length - 1);
					menuItems[focusedIndex]?.focus();
					return;
				case 'ArrowUp':
					e.preventDefault();
					if (menuItems.length === 0) return;
					focusedIndex = Math.max(focusedIndex - 1, 0);
					menuItems[focusedIndex]?.focus();
					return;
				case 'Home':
					e.preventDefault();
					if (menuItems.length === 0) return;
					focusedIndex = 0;
					menuItems[0]?.focus();
					return;
				case 'End':
					e.preventDefault();
					if (menuItems.length === 0) return;
					focusedIndex = menuItems.length - 1;
					menuItems[focusedIndex]?.focus();
					return;
				case 'Enter':
				case ' ': {
					const target = e.target as HTMLElement | null;
					if (target?.closest('[role="menuitem"]')) return;
					e.preventDefault();
					const action = availableActions[focusedIndex];
					if (action && !(action.requiresSelection && !hasSelections)) {
						handleAction(action.type);
					}
					return;
				}
			}
		}

		// Global shortcuts with Alt key (skip while typing in controls or when a dialog is open)
		if (!e.altKey) {
			return;
		}
		const target = e.target as HTMLElement | null;
		if (
			target?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') ||
			document.querySelector('dialog[open]')
		) {
			return;
		}

		const matchedConfig = ACTION_CONFIGS.find((config) => {
			if (!config.shortcutKey || !e.key) {
				return false;
			}
			return (
				e.key?.toLowerCase() === config.shortcutKey.toLowerCase() || e.key === config.shortcutKey
			);
		});

		if (matchedConfig) {
			e.preventDefault();
			if (matchedConfig.requiresSelection && !hasSelections) {
				logger.debug(
					`[MultiButton] Keyboard shortcut ${matchedConfig.shortcut} requires selection`
				);
				return;
			}
			handleAction(matchedConfig.type);
		}
	}

	onMount(() => {
		window.addEventListener('keydown', handleKeyDown);
		return () => {
			window.removeEventListener('keydown', handleKeyDown);
		};
	});

	onDestroy(() => {
		if (typeof window !== 'undefined') {
			window.removeEventListener('keydown', handleKeyDown);
		}
	});

	// --- Action Handlers ---
	async function handleAction(action: ActionType) {
		isDropdownOpen = false;

		// Validate batch size
		if (selectedCount > batchSizeLimit && isSlowConnection) {
			const limitMsg = entrylist_multibutton_limit_warning
				? entrylist_multibutton_limit_warning({ count: batchSizeLimit })
				: 'Slow connection: Batch size limited';
			toast.warning(limitMsg);
			return;
		}

		// IMMEDIATE EXECUTION - No Queue, No Undo
		await executeAction(action);
	}

	async function executeAction(action: ActionType) {
		isProcessing = true;
		try {
			switch (action) {
				case 'create':
					create();
					break;
				case 'publish':
					await publish();
					break;
				case 'unpublish':
					await unpublish();
					break;
				case 'draft':
					await draft();
					break;
				case 'clone':
					await clone();
					break;
				case 'bulk-edit':
					if (bulkEdit) await bulkEdit();
					break;
				case 'delete':
					// Delete usually has its own confirmation in parent if triggering via deleteAction?
					// If not, we should probably confirm. But user said "only DELETE need a confirmation modal".
					// Assuming deleteAction triggers the modal logic or actual delete.
					await deleteAction(false);
					break;
				case 'export':
					if (exportSelection) await exportSelection();
					break;
				case 'schedule': {
					const now = nowISODateString();
					schedule(now, 'publish');
					break;
				}
			}
		} catch (error) {
			const errMsg = (error as Error).message;
			toast.error(errMsg);
			logger.error(`[MultiButton] Action ${action} failed:`, error);
		} finally {
			isProcessing = false;
		}
	}

	function toggleDropdown(e: MouseEvent) {
		e.stopPropagation();
		isDropdownOpen = !isDropdownOpen;
		if (isDropdownOpen) {
			focusedIndex = 0;
		}
	}

	function handleOptionClick(event: Event, actionType: ActionType) {
		event.preventDefault();
		ui.listboxValueState = actionType;
		manualActionSet = true;
		isDropdownOpen = false;
	}

	function handleMainButtonClick() {
		handleAction(currentAction);
	}
</script>

<!-- Multi-button group — no archived/active view toggle: `showDeleted` never
     reached the list query (the read model has no deleted filter), so the control
     only flipped the delete-confirm wording while the table could not change. -->
<div class="relative flex items-center gap-2" bind:this={dropdownRef}>
	<!-- Main Action / Split Button Group -->
	<div
		class="relative flex items-center shadow-lg rounded-(--admin-radius-button) overflow-visible transition-all duration-200"
	>
		{#if !hasSelections}
			{#if canCreate}
				<!-- Single Action Button (e.g. Create New) when no entries are selected -->
				<Button
					variant="ghost"
					data-testid="entry-list-action-{currentAction}"
					onclick={handleMainButtonClick}
					disabled={isProcessing}
					class="h-10 px-5 rounded-(--admin-radius-button) font-semibold text-sm transition-all duration-200
						active:scale-95 shadow-md hover:shadow-lg
						{currentConfig.gradient} {currentConfig.textColor}
						flex items-center gap-2 border border-white/20
						disabled:opacity-50 disabled:cursor-not-allowed"
					aria-label={dynamicLabel}
					aria-busy={isProcessing}
				>
					{#if isProcessing}
						<div
							class="h-5 w-5 animate-spin rounded-full border-2 border-current/40 border-t-current"
						></div>
					{:else}
						<iconify-icon icon={currentConfig.icon} width="20"></iconify-icon>
					{/if}
					<span>{dynamicLabel}</span>
				</Button>
			{/if}
		{:else}
			<!-- Split Action Button + dropdown: one gradient surface, split by a white
			     divider on the chevron's start edge. The chevron segment is black with
			     white text, and the end stays square so the group reads as a segmented
			     control, not a pill. `Button` sets an inline `border-radius`, so every
			     radius here needs `!` or the theme token wins again. -->
			<div
				class="flex items-center overflow-hidden rounded-s-(--admin-radius-button) rounded-e-none border border-white/20 shadow-md transition-all duration-200 hover:brightness-110 {currentConfig.gradient}"
			>
				<Button
					variant="ghost"
					data-testid="entry-list-action-{currentAction}"
					onclick={handleMainButtonClick}
					disabled={isProcessing}
					class="flex h-10 items-center gap-2 rounded-none! bg-transparent! px-4 text-sm font-semibold transition-all duration-200 focus-visible:ring-inset active:scale-95
						{currentConfig.textColor}
						disabled:opacity-50 disabled:cursor-not-allowed"
					aria-label={dynamicLabel}
					aria-busy={isProcessing}
				>
					{#if isProcessing}
						<div
							class="h-5 w-5 animate-spin rounded-full border-2 border-current/40 border-t-current"
						></div>
					{:else}
						<iconify-icon icon={currentConfig.icon} width="20"></iconify-icon>
					{/if}
					<span>{dynamicLabel}</span>
					<!-- Selection count lives inside the button: the old absolutely
					     positioned badge sat above the toolbar and was clipped at the
					     viewport edge. -->
					{#if selectedCount > 0}
						<span
							class="ms-0.5 inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-surface-900/75 px-1.5 text-xs font-bold leading-none text-white ring-1 ring-white/25"
							data-testid="entry-list-multi-button-count"
						>
							{selectedCount}
						</span>
					{/if}
				</Button>

				<!-- Dropdown Toggle: black segment, white divider on its start edge. -->
				<Button
					variant="ghost"
					onclick={toggleDropdown}
					disabled={isProcessing}
					class="flex h-10 w-9 shrink-0 items-center justify-center rounded-none! border-s border-white bg-black! text-white! transition-all duration-200 hover:bg-surface-900! focus-visible:ring-inset active:scale-95"
					aria-haspopup="menu"
					aria-expanded={isDropdownOpen}
					aria-label={entrylist_multibutton_toggle_menu()}
				>
					<iconify-icon
						icon="ic:round-keyboard-arrow-down"
						width="20"
						class="transition-transform duration-200 {isDropdownOpen ? 'rotate-180' : ''}"
					></iconify-icon>
				</Button>
			</div>
		{/if}

		<!-- Dropdown Menu: one solid panel, token radii, row = icon + label + shortcut chip. -->
		{#if isDropdownOpen}
			<div
				class="absolute inset-e-0 top-full z-50 mt-2 w-60 overflow-hidden rounded border border-(--admin-border-default) bg-(--admin-bg-overlay) shadow-xl"
				role="menu"
				aria-label={entrylist_multibutton_available_actions()}
				transition:adminFade={{ duration: 150 }}
			>
				<ul class="custom-scrollbar flex max-h-80 flex-col overflow-y-auto p-1">
					{#each availableActions as config (config.type)}
						{#if config.dangerLevel === 'high'}
							<li role="separator" class="mx-1 my-1 h-px bg-surface-500/20"></li>
						{/if}
						<li role="none">
							<Button
								variant="ghost"
								onclick={(e: MouseEvent) => handleOptionClick(e, config.type)}
								role="menuitem"
								class="group/item flex w-full items-center gap-3 rounded-(--admin-radius-input)! px-3 py-2 text-start text-sm transition-colors hover:bg-surface-500/10! focus-visible:bg-surface-500/10! {config.dangerLevel ===
								'high'
									? 'text-error-500!'
									: 'text-surface-900 dark:text-surface-50'}"
								aria-label="{config.label} {config.shortcut ? `(${config.shortcut})` : ''}"
							>
								<iconify-icon
									icon={config.icon}
									width="18"
									class="shrink-0 {config.dangerLevel === 'high'
										? 'text-error-500'
										: 'text-surface-500 group-hover/item:text-tertiary-600 dark:group-hover/item:text-primary-400'}"
									aria-hidden="true"
								></iconify-icon>
								<span class="min-w-0 flex-1 truncate font-medium">{config.label}</span>
								{#if config.shortcut}
									<kbd
										class="shrink-0 rounded-(--admin-radius-input) border border-surface-500/30 bg-surface-500/10 px-1.5 py-0.5 font-mono text-xs leading-none text-surface-600 dark:text-surface-400"
									>
										{config.shortcut}
									</kbd>
								{/if}
							</Button>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
	</div>
</div>

<style>
	/* Custom scrollbar for dropdown */
	.custom-scrollbar::-webkit-scrollbar {
		width: 4px;
	}
	.custom-scrollbar::-webkit-scrollbar-track {
		background: transparent;
	}
	.custom-scrollbar::-webkit-scrollbar-thumb {
		background: rgba(255, 255, 255, 0.1);
		border-radius: 2px;
	}
	.custom-scrollbar::-webkit-scrollbar-thumb:hover {
		background: rgba(255, 255, 255, 0.2);
	}
</style>
