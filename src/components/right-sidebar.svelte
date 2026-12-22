<!--
@file src/components/right-sidebar.svelte
@component RightSidebar – Collection entry management (save, status, schedule, metadata)

@features
- Centralized validation & change tracking
- Save with proper validation guard
- Status toggle with loading state
- Schedule publication modal
- Clone/delete with permission checks
- Clean display of created/updated metadata
-->

<script lang="ts">
	import { ui } from '@src/stores/ui-store.svelte';
	import { validationStore } from '@src/stores/validation-store.svelte';
	import Button from '@components/ui/button.svelte';
	// Components
	import Toggle from '@components/ui/toggle.svelte';
	import Badge from '@components/ui/badge.svelte';
	import { StatusTypes } from '@src/content/status';
	// ParaglideJs
	import {
		button_delete,
		button_next,
		button_save,
		sidebar_created,
		sidebar_createdby,
		sidebar_updated,
		sidebar_will_publish_on,
		siedabar_publish_options,
		status_clone,
		status_publish,
		status_state_published,
		status_state_unpublished,
		validation_fix_before_save
	} from '@src/paraglide/messages';
	import { collections } from '@src/stores/collection-store.svelte';
	// Stores
	import { screen } from '@src/stores/screen-size-store.svelte';

	// Utils
	import { logger } from '@utils/logger';
	import { formatDisplayDate } from '@utils/date';
	import { showScheduleModal } from '@utils/modal.svelte';
	import { navigationManager } from '@utils/navigation';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { page } from '$app/state';
	import Slot from '@src/components/system/slot.svelte';
	import Collections from '@src/components/collections.svelte';
	import { getThemeContext } from '@components/ui/theme-context.svelte';
	// Utils
	import {
		cloneCurrentEntry,
		createScheduleJob,
		deleteCurrentEntry,
		saveEntry
	} from '../utils/entry-actions';

	interface Entry {
		_id?: string;
		_scheduled?: string | number | Date;
		createdAt?: string;
		createdBy?: string;
		status?: string;
		updatedAt?: string;
		updatedBy?: string;
	}

	// --- Derived from page & stores ---
	let user = $derived(page.data.layoutUser ?? page.data.user);
	// `GET /api/user/:id` is `user:read`-gated; without the grant the lookup only
	// produces a forbidden request on every entry open.
	let canReadUsers = $derived((page.data as { canReadUsers?: boolean }).canReadUsers === true);
	let isAdmin = $derived(page.data.isAdmin === true);
	let isReadOnly = $derived(
		Boolean(page.data?.readOnly) ||
			Boolean(page.data?.lockedUnderReview) ||
			page.url.searchParams.get('review') === 'true'
	);

	let currentMode = $derived(collections.mode);
	let currentCollection = $derived(collections.active);
	let currentEntry = $derived(collections.activeValue as Entry | null);
	const saveBlockedId = $props.id();

	let isFormValid = $derived(validationStore.isValid);
	let hasChanges = $derived(collections.hasChanges);
	let saveTargetKey = $derived(`${currentMode}:${currentEntry?._id ?? 'new'}`);
	let failedSaveTarget = $state<string | null>(null);
	let hasSaveError = $derived(
		Boolean(collections.error) || (failedSaveTarget !== null && failedSaveTarget === saveTargetKey)
	);
	let hasValidationError = $derived(
		!isFormValid && (currentMode !== 'create' || validationStore.surfaced || collections.interacted)
	);
	let hasStatusError = $derived(hasSaveError || hasValidationError);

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

	let scheduleTimestamp = $derived(
		currentEntry?._scheduled ? Number(currentEntry._scheduled) : null
	);

	// --- Permissions & UI logic ---
	let showSidebar = $derived(!page.error && ['edit', 'create'].includes(currentMode) && canWrite);

	// Theme-aware: show collections in end sidebar?
	const themeCtx = getThemeContext();
	const showCollectionsHere = $derived(
		themeCtx?.features?.layoutRegions?.collections === 'right' ||
			themeCtx?.features?.layoutRegions?.collections === 'both'
	);

	let shouldDisableStatusToggle = $derived(
		!canPublish ||
			(currentMode === 'create' && !ui.isRightSidebarVisible) ||
			(currentMode === 'edit' && !ui.isRightSidebarVisible && !screen.isDesktop) ||
			collections.isStatusLoading
	);

	let isMenuCollection = $derived(
		currentCollection?.name === 'Menu' || currentCollection?.slug === 'menu'
	);

	// --- Next button handling ---
	// Restore logic for MegaMenu wizard support
	let nextAction = $state<(() => void | Promise<void>) | null>(null);

	$effect(() => {
		// Logic: If it's the Menu collection in create mode, we ENABLE the Next button.
		if (isMenuCollection && currentMode === 'create') {
			ui.wizard.shouldShowNextButton = true;
			// If ui.wizard.saveLayerStore is explicitly set (by widget?), use it.
			nextAction = ui.wizard.saveLayerStore;
		} else {
			ui.wizard.shouldShowNextButton = false;
			nextAction = null;
		}
	});

	// --- Helpers ---
	let resolvedUserNames = $state<Record<string, string>>({});

	// Server-resolved display names keyed by user id (`createdBy` / `updatedBy`),
	// passed by the collection route load. Covers co-authors without `user:read`.
	let authorNames = $derived.by(() => {
		const value = (page.data as { authorNames?: unknown } | undefined)?.authorNames;
		return value && typeof value === 'object' ? (value as Record<string, string>) : {};
	});

	function isUUID(str: string): boolean {
		// Support both standard UUIDs (with dashes) and dashless UUIDs (32 hex chars)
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

	function getDisplayName(value: string | undefined | null): string {
		if (!value) {
			// A new entry is created by the signed-in user, not "system" (retest m4).
			if (currentMode === 'create') return currentUserLabel() ?? 'system';
			return 'system';
		}

		// The signed-in user's own snapshot is always the freshest label.
		if (user && user._id === value) {
			const self = currentUserLabel();
			if (self) return self;
		}

		// Server-resolved names (collection load) win; client lookups fill the rest.
		const resolved = (authorNames[value] ?? resolvedUserNames[value] ?? '').trim();
		if (resolved) return resolved;

		if (isUUID(value)) {
			// UUID fallback: show truncated ID instead of raw UUID for unresolved users
			return `User ${value.substring(0, 8)}...`;
		}

		return value;
	}

	$effect(() => {
		if (!canReadUsers) return;
		const ids = [currentEntry?.createdBy, currentEntry?.updatedBy].filter(
			(id): id is string =>
				typeof id === 'string' &&
				isUUID(id) &&
				(!user || user._id !== id) &&
				!(id in authorNames) &&
				!(id in resolvedUserNames)
		);
		if (ids.length === 0) return;

		const uniqueIds = Array.from(new Set(ids));
		const entryId = currentEntry?._id ? String(currentEntry._id) : '';
		const collectionId = currentCollection?._id ? String(currentCollection._id) : '';
		const controller = new AbortController();

		void (async () => {
			const updates: Record<string, string> = {};
			for (const uid of uniqueIds) {
				try {
					const res = await fetch(`/api/user/${encodeURIComponent(uid)}`, {
						signal: controller.signal
					});
					if (!res.ok) continue;
					const json = (await res.json()) as {
						data?: { username?: string; firstName?: string; lastName?: string; email?: string };
						username?: string;
						firstName?: string;
						lastName?: string;
						email?: string;
					};
					const u = json?.data ?? json;
					const label =
						(u?.username && !isUUID(u.username) ? u.username : '') ||
						[u?.firstName, u?.lastName].filter(Boolean).join(' ') ||
						(u?.email ? u.email.split('@')[0] : '');
					if (label) updates[uid] = label;
				} catch (err) {
					if ((err as Error)?.name === 'AbortError') return;
					logger.debug('[RightSidebar] user lookup skipped:', err);
				}
			}

			const missing = uniqueIds.filter((uid) => !updates[uid]);
			if (missing.length > 0 && entryId && collectionId) {
				try {
					const wfRes = await fetch(
						`/api/workflows?entryId=${encodeURIComponent(entryId)}&collectionId=${encodeURIComponent(collectionId)}`,
						{ signal: controller.signal }
					);
					if (wfRes.ok) {
						const wfJson = (await wfRes.json()) as {
							success?: boolean;
							data?: { actorNames?: Record<string, string> };
						};
						const actorNames = wfJson?.data?.actorNames;
						if (actorNames) {
							for (const uid of missing) {
								const name = actorNames[uid]?.trim();
								if (name) updates[uid] = name;
							}
						}
					}
				} catch (err) {
					if ((err as Error)?.name === 'AbortError') return;
					logger.debug('[RightSidebar] workflow actor lookup skipped:', err);
				}
			}

			if (Object.keys(updates).length > 0 && !controller.signal.aborted) {
				resolvedUserNames = { ...resolvedUserNames, ...updates };
			}
		})();

		return () => controller.abort();
	});

	function formatDate(dateStr: string | Date | number | undefined | null): string {
		if (!dateStr) {
			return '-';
		}
		const formatted = formatDisplayDate(dateStr, undefined, {
			year: 'numeric',
			month: 'short',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit'
		});
		return formatted === 'Invalid Date' ? '-' : formatted;
	}

	/**
	 * Rows handed to the editor are a widget projection and can drop the system
	 * timestamps, which left a saved entry showing "-" for Created/Updated. Fall
	 * back to the SSR list row for the same `_id` — same data, already on the page.
	 */
	const listEntries = $derived(
		((page.data as { entries?: unknown } | null)?.entries as Entry[] | undefined) ?? []
	);

	function timestampOf(key: 'createdAt' | 'updatedAt'): string | Date | number | undefined {
		const direct = currentEntry?.[key];
		if (direct) return direct;
		const id = currentEntry?._id;
		if (!id) return undefined;
		const row = listEntries.find((entry) => String(entry?._id) === String(id));
		return row?.[key];
	}

	let dates = $derived({
		created: formatDate(timestampOf('createdAt')),
		updated: formatDate(timestampOf('updatedAt'))
	});

	// --- Actions ---
	function handleClone() {
		cloneCurrentEntry();
	}

	function handleDelete() {
		deleteCurrentEntry(isAdmin);
	}

	async function toggleStatus(newValue: boolean): Promise<boolean> {
		return await collections.toggleStatus(newValue, 'RightSidebar');
	}

	function openSchedule() {
		showScheduleModal({
			initialAction: currentEntry?.status === StatusTypes.publish ? 'publish' : 'unpublish',
			onSchedule: (date: Date, action: string) => {
				const timestamp = date.getTime();
				collections.activeValue = {
					...currentEntry!,
					status: StatusTypes.schedule,
					_scheduled: timestamp,
					_scheduledAction: action
				};
				toast.success(`Entry scheduled for ${action}.`);
			}
		});
	}

	async function save() {
		validationStore.markSurfaced();
		if (!isFormValid) {
			toast.warning(validation_fix_before_save());
			return;
		}

		// In edit mode: no changes → just navigate back
		if (currentMode === 'edit' && !hasChanges) {
			logger.debug('[RightSidebar] No changes – navigating to list');
			ui.forceUpdate();
			await navigationManager.toList();
			return;
		}

		// Prepare data
		const dataToSave = { ...currentEntry! };

		if (scheduleTimestamp) {
			dataToSave.status = StatusTypes.schedule;
			dataToSave._scheduled = scheduleTimestamp;
		} else {
			dataToSave.status = collections.getStatusForSave();
			dataToSave._scheduled = undefined;
		}

		// Attribution is server-owned: create stamps `createdBy` and update stamps
		// `updatedBy` with the actor id. The client must not write display names here
		// (round-1: updatedBy held the username while createdBy held the id).

		if (process.env.NODE_ENV !== 'production') {
			logger.debug('[RightSidebar] Saving entry:', dataToSave);
		}

		failedSaveTarget = null;
		const success = await saveEntry(dataToSave);
		if (!success) {
			failedSaveTarget = saveTargetKey;
			return;
		}

		// If scheduling, create a svelty_jobs record
		if (dataToSave.status === StatusTypes.schedule && scheduleTimestamp && currentCollection?._id) {
			await createScheduleJob(
				currentCollection._id as string,
				dataToSave,
				scheduleTimestamp,
				'RightSidebar'
			);
		}

		ui.forceUpdate();
		// One Save contract: the header Save returns to the list, so the sidebar Save
		// must too. Staying on `?edit=` after a create made the saved row invisible
		// to the list the user expects (and split the E2E contract by which button
		// the click landed on). The row is on the list; Edit re-opens it.
		await navigationManager.toList();
	}
</script>

{#if showSidebar || showCollectionsHere}
	<div class="flex h-full flex-col gap-4 overflow-y-auto px-2 py-3">
		<!-- Collections tree (when theme moves it to end sidebar) -->
		{#if showCollectionsHere}
			<div class="shrink-0">
				<Collections />
			</div>
			{#if showSidebar}
				<hr class="border-(--admin-border-default)" />
			{/if}
		{/if}

		{#if showSidebar}
			<!-- Special "Next" button for Menu wizard -->
			{#if ui.wizard.shouldShowNextButton && currentMode === 'create' && isMenuCollection}
				<Button variant="tertiary" type="button" onclick={nextAction!} class="w-full gap-2">
					<iconify-icon icon="carbon:next-filled" width="20"></iconify-icon>
					{button_next()}
				</Button>
			{:else}
				{#if !isReadOnly}
					<!-- A read-only review view must not offer entry actions (F-012 / NEW-02). -->
					<div class="contents" data-testid="entry-action-panel">
						<!-- Primary action + status -->
						<section
							class="shrink-0 rounded border border-(--admin-border-default) bg-(--admin-bg-card) p-3 shadow-xs"
						>
							<div class="mb-3 flex items-center justify-between gap-2">
								<div class="min-w-0">
									<p
										class="text-[11px] font-semibold uppercase tracking-wider text-(--admin-text-muted)"
									>
										Status
									</p>
									<p
										class="mt-0.5 truncate text-xs font-medium {collections.isStatusLoading
											? 'text-(--admin-text-body)'
											: hasStatusError
												? 'text-error-500 dark:text-error-400'
												: 'text-(--admin-text-body)'}"
									>
										{collections.isStatusLoading
											? 'Updating status...'
											: hasStatusError
												? 'Not saved — fix errors'
												: currentMode === 'create'
													? 'Not saved yet'
													: hasChanges
														? 'Unsaved changes'
														: 'All changes saved'}
									</p>
								</div>
								<Badge variant={collections.isPublish ? 'success' : 'warning'} size="sm">
									{collections.isPublish ? status_state_published() : status_state_unpublished()}
								</Badge>
							</div>

							<Button
								variant="primary"
								type="button"
								onclick={save}
								disabled={!isFormValid || !canWrite}
								aria-describedby={
									!isFormValid && validationStore.surfaced ? saveBlockedId : undefined
								}
								title={!isFormValid ? 'Fix validation errors before saving' : 'Save changes'}
								class="w-full gap-2"
							>
								<iconify-icon icon="material-symbols:save" width="20"></iconify-icon>
								{button_save()}
							</Button>

							{#if !isFormValid && validationStore.surfaced}
								<p
									id={saveBlockedId}
									class="mt-2 flex items-start gap-1.5 text-xs text-error-500 dark:text-error-400"
									role="status"
								>
									<iconify-icon
										icon="mdi:alert-circle-outline"
										width="14"
										aria-hidden="true"
									></iconify-icon>
									<span>{validation_fix_before_save()}</span>
								</p>
							{/if}

							<div
								class="mt-3 rounded border border-(--admin-border-default) bg-(--admin-bg-chip) px-2 py-1.5"
								title={
									!canPublish ? 'Publishing requires the content:publish permission' : undefined
								}
							>
								<!-- The label names the field, not the current state: a toggle that flips
								     between "Publish" and a red "Unpublish" reads as an action and paints an
								     off switch as an error (AUD-017). The Badge above already states status. -->
								<Toggle
									value={collections.isPublish}
									label={status_publish()}
									description={!canPublish ? 'Requires publish permission' : undefined}
									iconOn="ic:baseline-check-circle"
									iconOff="material-symbols:close"
									disabled={shouldDisableStatusToggle}
									onToggle={toggleStatus}
								/>
							</div>
						</section>

						{#if currentMode === 'edit'}
							<section class="shrink-0 space-y-2" aria-label="Entry actions">
								<Button
									variant="outline"
									type="button"
									onclick={handleClone}
									disabled={!canCreate}
									class="w-full justify-start gap-2"
								>
									<iconify-icon icon="bi:clipboard-data" width="16"></iconify-icon>
									<span class="truncate">{status_clone()}</span>
								</Button>

								<Button
									variant="error"
									type="button"
									onclick={handleDelete}
									disabled={!canDelete}
									class="w-full justify-start gap-2"
								>
									<iconify-icon icon="icomoon-free:bin" width="16"></iconify-icon>
									{button_delete()}
								</Button>
							</section>
						{/if}

						<!-- Publishing -->
						<section class="shrink-0 space-y-2">
							<h3
								class="text-[11px] font-semibold uppercase tracking-wider text-(--admin-text-muted)"
							>
								{siedabar_publish_options()}
							</h3>

							{#if scheduleTimestamp}
								<div
									class="rounded border border-(--admin-border-default) bg-(--admin-bg-chip) px-3 py-2"
								>
									<p class="text-xs font-medium text-(--admin-text-muted)">
										{sidebar_will_publish_on()}
									</p>
									<p class="mt-0.5 text-xs font-semibold text-tertiary-500 dark:text-primary-500">
										{formatDisplayDate(scheduleTimestamp)}
									</p>
								</div>
							{/if}

							<Button
								variant="outline"
								onclick={openSchedule}
								disabled={!canWrite}
								class="w-full justify-start gap-2"
							>
								<iconify-icon icon="bi:clock" width="16"></iconify-icon>
								<span class="truncate text-sm font-medium">
									{scheduleTimestamp ? 'Change schedule...' : 'Schedule publication...'}
								</span>
							</Button>

							{#if scheduleTimestamp}
								<Button
									variant="ghost"
									onclick={() => {
										collections.activeValue = {
											...currentEntry!,
											_scheduled: undefined,
											status: StatusTypes.draft
										};
										toast.success('Schedule cancelled');
									}}
									class="w-full justify-start gap-2 text-error-500 dark:text-error-400"
								>
									<iconify-icon icon="material-symbols:cancel" width="16"></iconify-icon>
									<span class="text-sm">Cancel Schedule</span>
								</Button>
							{/if}
						</section>
					</div>
				{/if}

				<!-- Authorship -->
				<section class="shrink-0 space-y-2">
					<h3 class="text-[11px] font-semibold uppercase tracking-wider text-(--admin-text-muted)">
						Authorship
					</h3>

					<div
						class="divide-y divide-(--admin-border-default) rounded border border-(--admin-border-default) bg-(--admin-bg-card)"
					>
						<div class="flex items-center justify-between gap-2 px-3 py-2">
							<span class="text-xs text-(--admin-text-muted)">{sidebar_createdby()}</span>
							<span class="truncate text-xs font-semibold text-(--admin-text-body)">
								{getDisplayName(currentEntry?.createdBy as string)}
							</span>
						</div>

						{#if currentEntry?.updatedBy}
							<div class="flex items-center justify-between gap-2 px-3 py-2">
								<span class="text-xs text-(--admin-text-muted)">Last updated by</span>
								<span class="truncate text-xs font-semibold text-(--admin-text-body)">
									{getDisplayName(currentEntry?.updatedBy as string)}
								</span>
							</div>
						{/if}
					</div>
				</section>

				<!-- Plugin inspector panels (audit history, verify chain) sit below the
				     entry metadata, next to the timestamp footer. -->
				<Slot name="entry_edit_sidebar" props={{ collection: currentCollection, currentEntry }} />

				<footer class="mt-auto shrink-0 border-t border-(--admin-border-default) pt-3">
					<div class="space-y-1.5 text-xs">
						<div class="flex items-center justify-between gap-2">
							<span class="text-(--admin-text-muted)">{sidebar_created()}</span>
							<span class="font-medium text-(--admin-text-body)">{dates.created}</span>
						</div>
						<div class="flex items-center justify-between gap-2">
							<span class="text-(--admin-text-muted)">{sidebar_updated()}</span>
							<span class="font-medium text-(--admin-text-body)">{dates.updated}</span>
						</div>
					</div>
				</footer>
			{/if}
		{/if}
	</div>
{/if}
