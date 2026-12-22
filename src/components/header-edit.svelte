<!--
@file src/components/header-edit.svelte
@component Collection entry header for edit/create/view modes (mobile-first quick actions + Ctrl/Cmd+S).

Features:
- Responsive Save, TranslationStatus, Show More menu, and Cancel (>=40px touch targets)
- Shared schedule creation and server-owned attribution (parity with RightSidebar)
- Role-based permissions and AUD-017 status toggle label parity
-->

<script lang="ts">
	import { ui } from '@src/stores/ui-store.svelte';
	import { validationStore } from '@src/stores/validation-store.svelte';
	import Button from '@components/ui/button.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import Toggle from '@components/ui/toggle.svelte';
	import { formatDateTime } from '@utils/format-date';
	import type { CollectionEntry, FieldInstance } from '@src/content/types';
	import { StatusTypes } from '@src/content/status';
	// ParaglideJS
	import {
		button_delete,
		form_required,
		status_clone,
		status_publish,
		validation_fix_before_save
	} from '@src/paraglide/messages';
	import { setCollectionValue, collections } from '@src/stores/collection-store.svelte';
	import { modeTransitionGuard } from '@src/stores/mode-transition-guard.svelte';
	import { screen } from '@src/stores/screen-size-store.svelte';
	import { getFieldName } from '@utils/schema/field-utils';
	// --- Derived from page & stores ---
	import { logger } from '@utils/logger';
	import { modalState, showCloneModal, showScheduleModal, showConfirm } from '@utils/modal.svelte';
	import { attachSaveShortcut } from '@utils/save-shortcut';
	import { navigationManager } from '@utils/navigation';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { untrack } from 'svelte';
	// Modal types import
	// Stores
	import { page } from '$app/state';
	import Slot from '@src/components/system/slot.svelte';

	const loadTranslationStatus = memoizeLazyLoader(
		() => import('@src/components/collection-display/translation-status.svelte')
	);

	// --- Derived from page & stores ---
	let user = $derived(page.data.layoutUser ?? page.data.user);
	let isAdmin = $derived(page.data.isAdmin === true);

	// Server-resolved display names keyed by user id (`createdBy` / `updatedBy`).
	let authorNames = $derived.by(() => {
		const value = (page.data as { authorNames?: unknown } | undefined)?.authorNames;
		return value && typeof value === 'object' ? (value as Record<string, string>) : {};
	});

	let currentMode = $derived(collections.mode);
	let currentCollection = $derived(collections.active);
	let currentEntry = $derived(collections.activeValue as CollectionEntry | null);

	let isDesktop = $derived(screen.isDesktop);

	let isFormValid = $derived(validationStore.isValid);
	let hasChanges = $derived(collections.hasChanges);

	let canWrite = $derived(currentCollection?.permissions?.[user?.role]?.write !== false);
	let canCreate = $derived(currentCollection?.permissions?.[user?.role]?.create !== false);
	let canDelete = $derived(
		currentCollection?.permissions?.[user?.role]?.delete !== false &&
			(page.data as { canDeleteContent?: boolean }).canDeleteContent !== false
	);
	let canPublish = $derived(
		isAdmin ||
			(typeof (page.data as { canPublish?: boolean }).canPublish === 'boolean'
				? (page.data as { canPublish?: boolean }).canPublish === true
				: Array.isArray(user?.permissions) &&
					(user.permissions as string[]).includes('content:publish'))
	);

	// --- Local mutable state ---
	const moreMenuId = $props.id();
	let showMore = $state(false);
	// One save at a time: the Save button and Ctrl/Cmd+S guard on this, so a
	// held key or a double click cannot fire a second request.
	let isSaving = $state(false);

	// Schedule (not used in current logic – kept if needed later)
	let scheduleTimestamp = $derived(
		currentEntry?._scheduled ? Number(currentEntry._scheduled) : null
	);

	// Status toggle state & disable logic
	let publishToggle = $derived(collections.isPublish);
	let disableStatusToggle = $derived(
		!canPublish ||
			(currentMode === 'create' && ui.isRightSidebarVisible) ||
			(currentMode === 'edit' && ui.isRightSidebarVisible && isDesktop) ||
			collections.isStatusLoading
	);

	// Next button visibility (menu wizard)
	let showNextButton = $derived(
		ui.wizard.shouldShowNextButton &&
			currentMode === 'create' &&
			(currentCollection?.name === 'Menu' || currentCollection?.slug === 'menu')
	);

	// --- Effects ---
	$effect(() => {
		if (['edit', 'create'].includes(currentMode)) {
			untrack(() => (showMore = false));
		}
	});

	// --- Helpers ---
	function isUUID(str: string): boolean {
		return /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(str);
	}

	function currentUserLabel(): string | null {
		if (!user) return null;
		if (user.username && !isUUID(user.username)) return user.username;
		if (user.firstName || user.lastName) {
			return [user.firstName, user.lastName].filter(Boolean).join(' ');
		}
		if (user.email) return user.email.split('@')[0];
		return null;
	}

	function getDisplayName(value: string | null | undefined = undefined): string {
		if (!value) {
			if (currentMode === 'create') return currentUserLabel() ?? 'system';
			return 'system';
		}
		if (user && user._id === value) {
			const self = currentUserLabel();
			if (self) return self;
		}
		const resolved = authorNames[value]?.trim();
		if (resolved) return resolved;
		if (isUUID(value)) {
			return `User ${value.substring(0, 8)}...`;
		}
		return value;
	}

	// --- Actions ---
	async function toggleStatus(newValue: boolean): Promise<void> {
		await collections.toggleStatus(newValue, 'HeaderEdit');
	}

	function openSchedule(): void {
		showScheduleModal({
			initialAction: currentEntry?.status === StatusTypes.publish ? 'publish' : 'unpublish',
			onSchedule: (date: Date, action: string) => {
				setCollectionValue({
					...currentEntry!,
					status: StatusTypes.schedule,
					_scheduled: date.getTime(),
					_scheduledAction: action
				});
			}
		});
	}

	type FieldNode = {
		db_fieldName?: string;
		name?: string;
		label?: string;
		fields?: FieldNode[];
		[key: string]: unknown;
	};

	function getFieldLabel(key: string): string {
		if (!key) return '';
		const fields = (currentCollection?.fields || []) as unknown as FieldNode[];

		function findField(list: FieldNode[], target: string): FieldNode | null {
			for (const f of list) {
				if (!f || typeof f !== 'object') continue;
				if (f.db_fieldName === target || f.name === target || f.label === target) {
					return f;
				}
				if (
					f.label &&
					getFieldName(f as unknown as Partial<FieldInstance> & { label: string }, false) === target
				) {
					return f;
				}
				if (f.fields && Array.isArray(f.fields)) {
					const child = findField(f.fields, target);
					if (child) return child;
				}
			}
			return null;
		}

		// Direct match
		const direct = findField(fields, key);
		if (direct?.label) {
			return typeof direct.label === 'string' ? direct.label : String(direct.label);
		}

		// Nested dot notation match (e.g., "seo.title")
		if (key.includes('.')) {
			const parts = key.split('.');
			const parentField = findField(fields, parts[0]);
			if (parentField?.fields && Array.isArray(parentField.fields)) {
				const childField = findField(parentField.fields, parts.slice(1).join('.'));
				if (childField?.label) {
					const pLabel = parentField.label || parts[0];
					const cLabel = childField.label;
					return `${pLabel} (${cLabel})`;
				}
			}
			if (parentField?.label) {
				const humanChild = parts
					.slice(1)
					.map((p) => p.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()))
					.join(' ');
				return `${parentField.label} (${humanChild})`;
			}
		}

		// Fallback: convert snake_case/camelCase to Title Case
		return key
			.replace(/[._]/g, ' ')
			.replace(/([a-z])([A-Z])/g, '$1 $2')
			.replace(/\b\w/g, (c) => c.toUpperCase());
	}

	async function focusInvalidField(key: string): Promise<void> {
		// If edit tab is inactive, switch to tab 0
		const editTab = document.querySelector(
			'button[role="tab"][data-value="0"]'
		) as HTMLElement | null;
		if (editTab && editTab.getAttribute('aria-selected') !== 'true') {
			editTab.click();
			await new Promise((r) => requestAnimationFrame(r));
		}

		const escapeCss = (s: string) =>
			typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
				? CSS.escape(s)
				: s.replace(/([ #;?%&,.+*~':"!^$[\]()=>|/@])/g, '\\$1');

		const safeKey = escapeCss(key);
		const lastPart = key.includes('.') ? escapeCss(key.split('.').pop()!) : safeKey;
		const firstPart = key.includes('.') ? escapeCss(key.split('.')[0]!) : safeKey;

		const selectors = [
			`#${safeKey}`,
			`[name="${safeKey}"]`,
			`[data-fieldname="${safeKey}"]`,
			`[data-field-name="${safeKey}"]`,
			`#field-container-${safeKey}`,
			`[data-field-name="${firstPart}"]`,
			`#field-container-${firstPart}`,
			`[name="${lastPart}"]`,
			`#${lastPart}`
		];

		let targetEl: HTMLElement | null = document.getElementById(key);

		if (!targetEl) {
			for (const sel of selectors) {
				const found = document.querySelector<HTMLElement>(sel);
				if (found) {
					targetEl = found;
					break;
				}
			}
		}

		if (targetEl) {
			if (
				!['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(targetEl.tagName) &&
				!targetEl.hasAttribute('contenteditable')
			) {
				const focusable = targetEl.querySelector<HTMLElement>(
					'input:not([type="hidden"]), textarea, select, [contenteditable="true"], button, [tabindex="0"]'
				);
				if (focusable) {
					targetEl = focusable;
				}
			}

			targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
			if (typeof targetEl.focus === 'function') {
				targetEl.focus();
			}
		}
	}

	async function save(): Promise<void> {
		if (isSaving) return;
		isSaving = true;
		try {
			await persistEntry();
		} finally {
			isSaving = false;
		}
	}

	async function persistEntry(): Promise<void> {
		// A save attempt is the moment validation becomes actionable: every error
		// surface (summary, inline messages, disabled Save) is gated on this.
		validationStore.markSurfaced();
		if (!isFormValid) {
			const errorKeys = Object.keys(validationStore.errors || {}).filter(
				(k) => validationStore.errors[k]
			);
			if (errorKeys.length > 0) {
				const labels = Array.from(new Set(errorKeys.map(getFieldLabel)));
				toast.warning(`${validation_fix_before_save()} (${labels.join(', ')})`);
				await focusInvalidField(errorKeys[0]);
			} else {
				toast.warning(validation_fix_before_save());
			}
			return;
		}

		if (currentMode === 'edit' && !hasChanges) {
			toast.info('No changes to save');
			await navigationManager.toList();
			return;
		}

		const dataToSave = { ...currentEntry! };

		// Set status: schedule if timestamp present, otherwise use store status
		if (scheduleTimestamp) {
			dataToSave.status = StatusTypes.schedule;
			dataToSave._scheduled = scheduleTimestamp;
		} else {
			dataToSave.status = collections.getStatusForSave();
			dataToSave._scheduled = undefined;
		}

		// Attribution is server-owned (matches RightSidebar): the API stamps
		// `createdBy` / `updatedBy` with the actor id — never write display names here.
		const { createScheduleJob, saveEntry } = await import('@utils/entry-actions');
		const success = await saveEntry(dataToSave);
		if (!success) {
			return;
		}

		// If scheduling, create a svelty_jobs record
		if (dataToSave.status === StatusTypes.schedule && scheduleTimestamp && currentCollection?._id) {
			await createScheduleJob(
				currentCollection._id as string,
				dataToSave,
				scheduleTimestamp,
				'HeaderEdit'
			);
		}

		await navigationManager.toList();
	}

	// ── Ctrl/Cmd+S (M6) ───────────────────────────────────────────────────────
	// The editor had no binding, so the browser opened its own "Save page"
	// dialog and nothing was saved. The shortcut runs this component's save() —
	// the same function its Save button calls, so the same path, one request.
	// The decision (editor mode, open modal, save in flight, write permission)
	// lives in @utils/save-shortcut and is unit-tested there.
	// Bound here and nowhere else: HeaderEdit is mounted once per editor, while
	// RightSidebar renders for both the desktop aside and the mobile drawer — a
	// binding there could mean two listeners and two saves.
	$effect(() =>
		attachSaveShortcut({
			getContext: () => ({
				mode: currentMode,
				modalOpen: modalState.isOpen,
				saving: isSaving,
				canWrite
			}),
			runSave: save
		})
	);

	/**
	 * AUD-002: closing the editor used to discard edits silently, while System
	 * Settings showed an "Unsaved Changes" dialog for the same situation. The
	 * status panel is the source of truth — if it says "Unsaved changes", leaving
	 * asks first.
	 */
	async function cancel(): Promise<void> {
		if (hasChanges && currentMode !== 'view') {
			const discard = await showConfirm({
				title: 'Unsaved Changes',
				body: 'You have unsaved changes. Leave the editor without saving them?',
				confirmText: 'Discard changes',
				cancelText: 'Keep editing',
				theme: { color: 'warning', variant: 'soft' }
			});
			if (!discard) return;
		}

		document.dispatchEvent(new CustomEvent('cancelEdit', { bubbles: true }));
		setCollectionValue({});
		// Route transition, not a layout preference: write the shell state directly
		// so `rightSidebarTouched` is not poisoned for the next edit session.
		ui.state.rightSidebar = 'hidden';
		ui.state.leftSidebar = isDesktop ? 'full' : 'collapsed';
		ui.state.pageheader = 'hidden';
		ui.state.pagefooter = 'hidden';
		navigationManager.toList();
	}

	async function openDelete(): Promise<void> {
		const { deleteCurrentEntry } = await import('@utils/entry-actions');
		await deleteCurrentEntry(isAdmin);
	}

	function openClone(): void {
		showCloneModal({
			count: 1,
			onConfirm: async () => {
				if (!(currentEntry && currentCollection?._id)) {
					toast.warning('No entry or collection selected.');
					return;
				}
				const payload = { ...currentEntry };
				payload._id = undefined;
				payload.createdAt = undefined;
				payload.updatedAt = undefined;
				payload.status = StatusTypes.draft;
				payload.clonedFrom = currentEntry._id;

				// Loaded on demand so the app-wide header does not statically pull the
				// collection client into every admin route.
				const { createEntry, invalidateCollectionCache } = await import('@utils/api');
				const result = await createEntry(currentCollection._id, payload);
				if (result.success) {
					toast.success('Entry cloned successfully.');
					invalidateCollectionCache(currentCollection._id);
					if (typeof document !== 'undefined') {
						// The form's content is now committed as a new row; its draft is stale.
						const clonedId = (result.data as Record<string, unknown> | undefined)?._id;
						document.dispatchEvent(
							new CustomEvent('entrySaved', {
								bubbles: true,
								detail: {
									collectionId: currentCollection._id,
									entryId: clonedId ? String(clonedId) : undefined
								}
							})
						);
					}
					modeTransitionGuard.setMode('view');
				} else {
					toast.error(result.error || 'Failed to clone');
				}
			}
		});
	}

	// Menu wizard next action
	function next(): void {
		logger.debug('[HeaderEdit] Next clicked');
		if (ui.wizard.saveLayerStore) {
			ui.wizard.saveLayerStore();
		} else {
			// Fallback if needed
			save();
		}
	}
</script>

<header
	class={[
		'sticky top-0 z-20 grid h-14 w-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 border-b border-(--admin-border-default) bg-(--admin-bg-page) px-2 py-1',
		showMore && 'border-b-0'
	]}
>
	<div class="flex min-w-0 items-center gap-1.5">
		{#if ui.state.leftSidebar === 'hidden'}
			<Button
				variant="ghost"
				size="md"
				onclick={() => ui.toggle('leftSidebar', isDesktop ? 'full' : 'collapsed')}
				aria-label="Toggle sidebar"
				class="size-10! min-w-10! shrink-0 rounded-full! border border-(--admin-border-default) bg-(--admin-bg-card)! p-0! text-(--admin-text-body)!"
			>
				<iconify-icon icon="mingcute:menu-fill" width="20" aria-hidden="true"></iconify-icon>
			</Button>
		{/if}

		<div class="shrink-0 flex items-center">
			<iconify-icon
				icon={currentCollection?.icon ?? 'mdi:file-document'}
				width="24"
				class="text-error-500"
			></iconify-icon>
		</div>

		{#if currentCollection?.name && currentMode !== 'view'}
			<div class="flex-1 min-w-0">
				<div class="text-xs uppercase opacity-70 dark:opacity-100 dark:text-white leading-none">
					{currentMode}
				</div>
				<div class="text-sm font-bold capitalize truncate leading-tight">
					<span class="text-tertiary-500 dark:text-primary-500">{currentCollection.name}</span>
				</div>
			</div>
		{/if}
	</div>

	<div class="hidden min-w-0 items-center justify-center px-2 sm:flex">
		{#if ['edit', 'create'].includes(currentMode)}
			<span
				class="truncate whitespace-nowrap text-xs font-medium text-error-500 dark:text-error-400"
			>
				{form_required()}
			</span>
		{/if}
	</div>

	<div class="flex min-w-0 items-center justify-end justify-self-end gap-1.5">
		{#if !isDesktop}
			<svelte:boundary>
				{const { default: TranslationStatus } = await loadTranslationStatus()}
				<TranslationStatus />
			</svelte:boundary>

			{#if ['edit', 'create'].includes(currentMode)}
				{#if showNextButton}
					<Button
						variant="tertiary"
						size="md"
						onclick={next}
						aria-label="Next"
						class="size-10! min-w-10! shrink-0 rounded-full! p-0!"
					>
						<iconify-icon icon="carbon:next-filled" width="20" aria-hidden="true"></iconify-icon>
					</Button>
				{:else}
					<Button
						variant="primary"
						size="md"
						onclick={save}
						disabled={!isFormValid || !canWrite || isSaving}
						aria-label="Save"
						class="size-10! min-w-10! shrink-0 rounded-full! p-0!"
					>
						<iconify-icon icon="material-symbols:save" width="20" aria-hidden="true"></iconify-icon>
					</Button>
				{/if}
			{/if}

			<Button
				variant="ghost"
				size="md"
				onclick={() => (showMore = !showMore)}
				aria-label={showMore ? 'Show less' : 'Show more'}
				aria-expanded={showMore}
				aria-controls={moreMenuId}
				class="size-10! min-w-10! shrink-0 rounded-full! border border-(--admin-border-default) bg-(--admin-bg-card)! p-0! text-(--admin-text-body)!"
			>
				<iconify-icon
					icon={showMore ? 'mdi:chevron-up' : 'mdi:dots-horizontal'}
					width="20"
					aria-hidden="true"
				></iconify-icon>
			</Button>
		{:else}
			<!-- Desktop: Translation status visible by default -->
			<svelte:boundary>
				{const { default: TranslationStatus } = await loadTranslationStatus()}
				<TranslationStatus />
			</svelte:boundary>
		{/if}

		{#if !ui.wizard.headerActionButton}
			<Button
				variant="ghost"
				size="md"
				onclick={cancel}
				aria-label="Cancel"
				class="size-10! min-w-10! shrink-0 rounded-full! border border-(--admin-border-default) bg-(--admin-bg-card)! p-0! text-(--admin-text-body)!"
			>
				<iconify-icon icon="material-symbols:close" width="20" aria-hidden="true"></iconify-icon>
			</Button>
		{/if}
	</div>
</header>

{#if showMore}
	<div
		id={moreMenuId}
		class="flex flex-col gap-3 border-b border-(--admin-border-default) bg-(--admin-bg-card) px-4 py-3 text-center"
	>
		<div class="flex flex-wrap items-center justify-center gap-2">
			<!-- Status Toggle (AUD-017: stable label naming the field, not a red Unpublish action) -->
			<div
				class="flex min-h-10 items-center gap-2 rounded border border-(--admin-border-default) bg-(--admin-bg-chip) px-3 py-1.5"
			>
				<Toggle
					value={publishToggle}
					label={status_publish()}
					disabled={disableStatusToggle}
					onToggle={toggleStatus}
				/>
			</div>

			{#if ['edit', 'create'].includes(currentMode)}
				<!-- Schedule -->
				<Button
					variant="outline"
					size="md"
					onclick={openSchedule}
					disabled={!canWrite}
					class="gap-1.5"
				>
					<iconify-icon icon="bi:clock" width="16" aria-hidden="true"></iconify-icon>
					<span>Schedule</span>
				</Button>

				<!-- Clone -->
				<Button
					variant="outline"
					size="md"
					onclick={openClone}
					disabled={!canWrite || !canCreate}
					class="gap-1.5"
				>
					<iconify-icon icon="bi:clipboard-data" width="16" aria-hidden="true"></iconify-icon>
					<span>{status_clone()}</span>
				</Button>
			{/if}

			<!-- Delete -->
			<Button variant="error" size="md" onclick={openDelete} disabled={!canDelete} class="gap-1.5">
				<iconify-icon icon="icomoon-free:bin" width="16" aria-hidden="true"></iconify-icon>
				<span>{button_delete()}</span>
			</Button>
		</div>

		<Slot name="entry_edit_header" props={{ collection: currentCollection, currentEntry }} />

		<!-- Authorship -->
		<div
			class="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-(--admin-text-muted)"
		>
			<p>
				Created by:
				<span class="font-semibold text-(--admin-text-body)">
					{getDisplayName(currentEntry?.createdBy)}
				</span>
			</p>
			{#if currentEntry?.updatedBy}
				<p>
					Last updated by:
					<span class="font-semibold text-(--admin-text-body)">
						{getDisplayName(currentEntry?.updatedBy)}
					</span>
				</p>
			{/if}
			{#if scheduleTimestamp}
				<p class="font-medium text-tertiary-500 dark:text-primary-400">
					Will publish on: {formatDateTime(scheduleTimestamp)}
				</p>
			{/if}
		</div>
	</div>
{/if}
