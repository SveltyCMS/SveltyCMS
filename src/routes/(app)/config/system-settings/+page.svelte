<!--
@file src/routes/(app)/config/system-settings/+page.svelte
@component
**System Settings**

Catalog-driven settings grouped by domain. Mirrors the `(app)` page contract:
`AdminPageShell` + `AdminCard`, a page-local group rail (desktop) / picker
(mobile), and one panel per group.

@props
- data: { isAdmin: boolean, activeGroup: SettingGroup | null, activeGroupValues, groupsNeedingConfig }

### Features:
- Persistent group navigation (desktop rail, mobile select) — no reliance on the
  right-sidebar menu to switch groups
- URL-driven selection (`?group=…`) with the first group as the SSR fallback
- Warning dots for groups with empty required configuration
- Single-level cards (no card-in-card) and semantic `--admin-*` tokens
-->

<script lang="ts">
	// Components
	import GroupIcon from '@src/components/group-icon.svelte';
	import { groupsNeedingConfig } from './settings-state.svelte';
	import { hydration } from '@src/stores/hydration.svelte';
	import { setRouteContext } from '@src/stores/ui-store.svelte.ts';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import AdminSaveBar from '@components/ui/admin-save-bar.svelte';
	import Alert from '@components/ui/alert.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import {
		button_save,
		settings_discard,
		syssettings_action_required,
		syssettings_check_structure,
		syssettings_collections_moved,
		syssettings_configure_before_prod,
		syssettings_configure_following,
		syssettings_db_updated,
		syssettings_groups_need,
		syssettings_group_needs,
		syssettings_intro_part1,
		syssettings_logical_groups,
		syssettings_media_moved,
		syssettings_mode,
		syssettings_mt_heading,
		syssettings_mt_intro,
		syssettings_open,
		syssettings_repair_aria,
		settings_loading,
		settings_no_results,
		settings_search_placeholder,
		syssettings_select_group,
		syssettings_selected_group_missing_part1,
		syssettings_selected_group_missing_part2,
		syssettings_title,
		syssettings_warnings,
		unsaved_changes_title
	} from '@src/paraglide/messages';
	import { onMount, untrack } from 'svelte';
	import { navigateSafely } from '@utils/navigation';
	import { page } from '$app/state';
	import GenericSettingsGroup from './generic-settings-group.svelte';

	// Import settings structure
	import {
		filterSettingGroups,
		getSettingGroupSummariesByRole
	} from '@src/services/system/settings-groups.meta';
	import { showConfirm } from '@utils/modal.svelte';
	import Button from '@components/ui/button.svelte';
	import Toggle from '@components/ui/toggle.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { lazyModule, memoizeLazyLoader } from '@utils/lazy-module';

	const loadAdminRemote = lazyModule(() => import('./admin.remote'));
	// Rendered only for the GDPR group; kept out of the page chunk so the other
	// settings groups do not pay for its export/anonymise code.
	const loadGdprSettings = memoizeLazyLoader(
		() => import('@src/components/system/gdpr-settings.svelte')
	);

	// Page load payload (set by +page.server.ts): role-filtered group catalog,
	// active-group values and the groups that still need configuration.
	const { data } = $props();

	// 🚀 DERIVED: the navigator uses the static role-filtered summaries, so SSR
	// paints immediately; the panel descriptor comes from the server load.
	const availableGroups = $derived(
		getSettingGroupSummariesByRole(data.isAdmin).sort((a, b) => a.name.localeCompare(b.name))
	);
	let hasUnsavedChanges = $state(false);
	let saveTrigger = $state<{ fire: () => void; discard?: () => void; reset?: () => void }>({
		fire: () => {}
	});
	let saving = $state(false);
	const LEAVE_SETTINGS_MESSAGE = 'You have unsaved settings changes. Leave this page anyway?';

	function handleDiscardSettings() {
		saveTrigger.discard?.();
		hasUnsavedChanges = false;
	}

	function selectGroup(groupId: string) {
		if (groupId === activeGroupId) return;
		const url = new URL(page.url.href);
		url.searchParams.set('group', groupId);
		navigateSafely(`${url.pathname}?${url.searchParams.toString()}`, { reset: false });
	}

	// Repair Action State
	let isRepairing = $state(false);
	let repairResult = $state<{ success: boolean; message?: string; error?: string } | null>(null);

	// Multi-Tenancy Migration State
	let migrationResult = $state<{
		success: boolean;
		message?: string;
		error?: string;
		details?: any;
	} | null>(null);
	let structureInfo = $state<{
		isMultiTenant?: boolean;
		needsMigration?: boolean;
		pendingAction?: 'to-multi' | 'to-single' | null;
		warnings?: string[];
	} | null>(null);
	let isMigrating = $state(false);

	async function checkStructure() {
		isMigrating = true;
		try {
			const { detectTenantStructure } = await loadAdminRemote();
			const result = await detectTenantStructure({});
			if (result.success) {
				structureInfo = result;
			} else {
				structureInfo = { warnings: [result.error || 'Check failed'] };
			}
		} catch (e: unknown) {
			structureInfo = { warnings: [e instanceof Error ? e.message : 'Check failed'] };
		} finally {
			isMigrating = false;
		}
	}

	async function runMigration() {
		isMigrating = true;
		migrationResult = null;
		try {
			const { runTenantMigration } = await loadAdminRemote();
			const direction = structureInfo?.needsMigration
				? structureInfo.pendingAction === 'to-single'
					? 'to-single'
					: 'to-multi'
				: 'to-multi';
			const result = await runTenantMigration({ direction, tenantId: 'primary' });
			if (result.success) {
				migrationResult = { success: true, message: result.message, details: result.details };
				toast.success(result.message || 'Migration completed successfully');
				await checkStructure();
			} else {
				migrationResult = { success: false, error: result.error || 'Migration failed' };
				toast.error(result.error || 'Migration failed');
			}
		} catch (e: unknown) {
			migrationResult = {
				success: false,
				error: e instanceof Error ? e.message : 'Migration failed'
			};
			toast.error(migrationResult.error ?? 'Migration failed');
		} finally {
			isMigrating = false;
		}
	}

	let isTogglingMt = $state(false);

	async function handleToggleMultiTenant(targetEnabled: boolean) {
		const confirmed = await showConfirm({
			title: targetEnabled ? 'Enable Multi-Tenancy' : 'Disable Multi-Tenancy',
			body: targetEnabled
				? 'Enabling multi-tenancy mode switches data isolation to per-tenant scopes. If you have existing flat collections, run "Migrate Now" to place them in the primary tenant directory. Proceed?'
				: 'Disabling multi-tenancy mode returns the CMS to single-tenant mode. Existing tenant-specific directories will remain on disk. Proceed?',
			confirmText: targetEnabled ? 'Enable' : 'Disable',
			cancelText: 'Cancel'
		});

		if (!confirmed) return;

		isTogglingMt = true;
		try {
			const { setMultiTenantConfig } = await loadAdminRemote();
			const result = await setMultiTenantConfig({ enabled: targetEnabled });
			if (result.success) {
				toast.success(result.message || 'Multi-tenancy configuration updated');
				await checkStructure();
			} else {
				toast.error(result.error || 'Failed to update multi-tenancy configuration');
			}
		} catch (e: unknown) {
			toast.error(e instanceof Error ? e.message : 'Failed to update multi-tenancy configuration');
		} finally {
			isTogglingMt = false;
		}
	}

	// Derived selection from URL. The first group is the SSR fallback so the
	// panel paints immediately instead of flashing an empty state before the
	// onMount redirect writes `?group=` into the URL.
	const selectedGroupId = $derived(page.url.searchParams.get('group'));
	const activeGroupId = $derived(selectedGroupId ?? availableGroups[0]?.id ?? '');
	const activeGroup = $derived(data.activeGroup);
	const groupOptions = $derived(
		availableGroups.map((group) => ({ value: group.id, label: group.name }))
	);
	let settingQuery = $state('');
	const quickSearchMatches = $derived(
		settingQuery.trim().length > 0
			? filterSettingGroups(availableGroups, settingQuery).slice(0, 8)
			: []
	);

	// Reset save button state when switching groups
	$effect(() => {
		void selectedGroupId; // track dependency for Svelte 5 reactivity
		hasUnsavedChanges = false;
	});

	// Track which groups need configuration from the server load payload.
	let storeHydrated = $state(false);
	$effect(() => {
		groupsNeedingConfig.clear();
		for (const id of data.groupsNeedingConfig) groupsNeedingConfig.add(id);
		storeHydrated = true;
	});

	// SSR renders from the load payload; once hydrated the shared store (which the
	// group form also updates after edits) takes over.
	const serverNeedsConfig = $derived(new Set(data.groupsNeedingConfig));
	const needsConfigIds = $derived(storeHydrated ? groupsNeedingConfig : serverNeedsConfig);
	const unconfiguredCount = $derived(needsConfigIds.size);

	onMount(() => {
		// Default selection if none in URL
		if (!selectedGroupId && availableGroups.length > 0) {
			const url = new URL(window.location.href);
			url.searchParams.set('group', availableGroups[0].id);
			navigateSafely(url.toString(), { replace: true });
		}
	});

	$effect(() => {
		untrack(() => {
			setRouteContext({ isSystemSettings: true });
		});
		return () => {
			untrack(() => {
				setRouteContext({ isSystemSettings: false });
			});
		};
	});
</script>

<AdminPageShell
	title={syssettings_title()}
	icon="mdi:cog-outline"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	titleCompact={true}
	spaceY="4"
>
	<div data-testid="system-settings-page" class="flex min-h-0 flex-1 flex-col gap-2.5 sm:gap-4">
		<!-- Sticky header controls: summary + search + mobile group picker -->
		<div class="shrink-0 space-y-2">
			<!-- Summary: group count + quick cross-group jump + unconfigured groups badge -->
			<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
				<p class="hidden sm:block text-sm text-(--admin-text-muted)">
					{syssettings_intro_part1()}{' '}<span
						class="font-semibold text-tertiary-600 dark:text-primary-400"
						data-testid="system-settings-group-count"
					>
						{availableGroups.length}
					</span>{' '}{syssettings_logical_groups()}
				</p>
				<div class="flex w-full flex-wrap items-center gap-2 sm:w-auto">
					<div class="w-full sm:w-64">
						<Input
							bind:value={settingQuery}
							type="search"
							inputClass="h-8 max-sm:h-10 text-sm"
							placeholder={settings_search_placeholder()}
							aria-label={settings_search_placeholder()}
							data-testid="settings-quick-search"
						/>
					</div>
					{#if unconfiguredCount > 0}
						<Badge variant="warning" size="sm">
							{unconfiguredCount}
							{unconfiguredCount === 1 ? syssettings_group_needs() : syssettings_groups_need()}
						</Badge>
					{/if}
				</div>
			</div>

			<!-- Mobile picker: the rail is hidden below lg -->
			<div class="flex items-center gap-2 lg:hidden">
				<div class="min-w-0 flex-1">
					<Select
						id="system-settings-group-select"
						value={activeGroupId}
						options={groupOptions}
						aria-label={syssettings_select_group()}
						onchange={(id) => selectGroup(id)}
						data_testid="system-settings-group-select"
					/>
				</div>
				<Tooltip
					title={`${syssettings_select_group()} — ${syssettings_intro_part1()} ${availableGroups.length} ${syssettings_logical_groups()}`}
				>
					<button
						type="button"
						aria-label={syssettings_select_group()}
						class="flex size-9 max-sm:size-10 shrink-0 items-center justify-center rounded-(--admin-radius-input) border border-(--admin-border-default) bg-(--admin-bg-input) text-(--admin-text-muted) transition-colors hover:text-(--admin-text-body)"
					>
						<iconify-icon
							icon="mdi:help-circle-outline"
							width="18"
							aria-hidden="true"
						></iconify-icon>
					</button>
				</Tooltip>
			</div>

			<AdminSaveBar
				dirty={hasUnsavedChanges}
				{saving}
				sticky={false}
				ignoreSamePathname={false}
				summary={unsaved_changes_title()}
				saveLabel={button_save()}
				discardLabel={settings_discard()}
				leaveTitle={unsaved_changes_title()}
				leaveMessage={LEAVE_SETTINGS_MESSAGE}
				onSave={() => saveTrigger.fire()}
				onDiscard={handleDiscardSettings}
				testId="system-settings-save-bar"
				saveTestId="system-settings-save-bar-save"
				discardTestId="system-settings-save-bar-discard"
			/>
		</div>

		<!-- Scrollable content area only (keeps header & group picker pinned) -->
		<div class="min-h-0 flex-1 overflow-y-auto space-y-3 pe-0.5 pb-4">
			{#if settingQuery.trim().length > 0}
				<AdminCard class="p-3" data-testid="settings-quick-search-results">
					{#if quickSearchMatches.length === 0}
						<p class="text-xs text-(--admin-text-muted)">{settings_no_results()}</p>
					{:else}
						<div class="flex flex-wrap gap-2">
							{#each quickSearchMatches as match (match.group.id)}
								<a
									href={`/config/system-settings?group=${match.group.id}`}
									data-preload="hover"
									onclick={() => (settingQuery = '')}
									class="inline-flex items-center gap-1.5 rounded border border-(--admin-border-default) bg-(--admin-bg-input) px-2.5 py-1 text-xs font-medium text-(--admin-text-body) transition-colors hover:border-tertiary-500 hover:text-tertiary-500 dark:hover:border-primary-500 dark:hover:text-primary-400"
								>
									<GroupIcon icon={match.group.icon} />
									<span>{match.group.name}</span>
									{#if match.matchedFieldLabel}
										<span class="text-(--admin-text-muted)">· {match.matchedFieldLabel}</span>
									{/if}
								</a>
							{/each}
						</div>
					{/if}
				</AdminCard>
			{/if}

			{#if repairResult}
				<div role="status" aria-live="polite" data-testid="system-settings-repair-status">
					<Alert variant={repairResult.success ? 'success' : 'error'}>
						<div class="flex items-center gap-3">
							<iconify-icon
								icon={repairResult.success ? 'mdi:check-circle' : 'mdi:alert-circle'}
								width="20"
								aria-hidden="true"
							></iconify-icon>
							<p>{repairResult.success ? repairResult.message : repairResult.error}</p>
						</div>
					</Alert>
				</div>
			{/if}

			{#if unconfiguredCount > 0}
				<div role="status" data-testid="system-settings-needs-config">
					<Alert variant="warning">
						<div class="text-sm">
							<strong>
								{syssettings_action_required()}
								{unconfiguredCount}
								{unconfiguredCount === 1 ? syssettings_group_needs() : syssettings_groups_need()}
								{syssettings_configure_before_prod()}
							</strong>
							<div class="mt-2 flex flex-wrap items-center gap-x-1 gap-y-1">
								<span>{syssettings_configure_following()}</span>
								{#each
									availableGroups.filter((g) => needsConfigIds.has(g.id)) as group, i (group.id)
								}
									<a
										href={`/config/system-settings?group=${group.id}`}
										data-preload="hover"
										class="inline-flex items-center gap-1 px-1 font-semibold underline decoration-dotted underline-offset-2 hover:opacity-90"
										data-testid={`settings-needs-config-${group.id}`}
									>
										<GroupIcon icon={group.icon} class="inline" />
										{group.name}
									</a>{i < unconfiguredCount - 1 ? ',' : ''}
								{/each}
							</div>
						</div>
					</Alert>
				</div>
			{/if}

			<!-- Selected group panel — group navigation lives in the global left sidebar -->
			<div class="min-w-0" data-testid="system-settings-group-panel">
				{#if activeGroup}
					{#key activeGroup.id}
						{#if activeGroup.id === 'gdpr'}
							<div data-testid={`settings-panel-${activeGroup.id}`}>
								<svelte:boundary>
									{const { default: GDPRSettings } = await loadGdprSettings()}
									<GDPRSettings group={activeGroup} />
									{#snippet pending()}
										<!-- Skeleton mirrors the GDPR panel's card grid so the panel
										     footprint is reserved until the chunk resolves. -->
										<div class="space-y-6 max-w-full pb-32" aria-busy="true">
											<div class="sr-only" role="status" aria-live="polite">
												{settings_loading()}
											</div>
											<div class="grid grid-cols-1 md:grid-cols-2 gap-6" aria-hidden="true">
												{#each [0, 1] as column (column)}
													<AdminCard class="p-6 rounded space-y-4 min-h-72">
														<div class="h-5 w-2/3 animate-pulse rounded bg-surface-500/10"></div>
														<div class="h-3 w-full animate-pulse rounded bg-surface-500/10"></div>
														<div class="h-3 w-4/5 animate-pulse rounded bg-surface-500/10"></div>
														<div class="h-9 w-full animate-pulse rounded bg-surface-500/10"></div>
														<div class="h-9 w-full animate-pulse rounded bg-surface-500/10"></div>
													</AdminCard>
												{/each}
											</div>
										</div>
									{/snippet}
								</svelte:boundary>
							</div>
						{:else}
							{#snippet cacheRepairSnippet()}
								<div class="w-full space-y-3">
									<div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
										<div>
											<h3 class="text-sm font-semibold flex items-center gap-1.5">
												<iconify-icon
													icon="mdi:tools"
													width="16"
													class="text-warning-500"
												></iconify-icon>
												<span>Cache Rebuild & Schema Sync</span>
											</h3>
											<p class="text-xs text-(--admin-text-muted) max-w-xl mt-0.5">
												Flushes memory and Redis schema caches, re-scans collection definitions, and
												synchronizes database models without restarting the server.
											</p>
										</div>
										<Button
											variant="warning"
											type="button"
											disabled={isRepairing}
											data-testid="system-settings-repair-cache"
											onclick={async () => {
												isRepairing = true;
												repairResult = null;
												try {
													const { repairContentCache } = await loadAdminRemote();
													const result = await repairContentCache();
													if (result.success) {
														repairResult = { success: true, message: result.message };
														setTimeout(() => {
															repairResult = null;
														}, 5000);
													} else {
														repairResult = {
															success: false,
															error: result.error || 'Repair failed'
														};
													}
												} catch (e: unknown) {
													repairResult = {
														success: false,
														error: e instanceof Error ? e.message || String(e) : 'Repair failed'
													};
												} finally {
													isRepairing = false;
												}
											}}
											aria-label={syssettings_repair_aria()}
											class="w-full shrink-0 items-center justify-center gap-1.5 sm:w-auto"
										>
											<iconify-icon
												icon="mdi:wrench"
												width="16"
												class={isRepairing ? 'animate-spin' : ''}
											></iconify-icon>
											<span>{isRepairing ? 'Syncing...' : 'Purge & Rebuild Cache'}</span>
										</Button>
									</div>
								</div>
							{/snippet}
							<AdminCard class="p-4 md:p-6" data-testid={`settings-panel-${activeGroup.id}`}>
								<GenericSettingsGroup
									group={activeGroup}
									initialValues={data.activeGroupValues}
									{groupsNeedingConfig}
									bind:saveTrigger
									bind:saving
									onUnsavedChanges={(val) => (hasUnsavedChanges = val)}
									children={activeGroup.id === 'cache' ? cacheRepairSnippet : undefined}
								/>
							</AdminCard>
						{/if}
					{/key}
				{:else if selectedGroupId}
					<AdminCard class="p-6" data-testid="system-settings-group-missing">
						<div class="flex flex-col items-center justify-center gap-3 text-center">
							<iconify-icon
								icon="mdi:folder-question-outline"
								width="32"
								class="text-(--admin-text-muted)"
								aria-hidden="true"
							></iconify-icon>
							<p class="text-(--admin-text-muted)">
								{syssettings_selected_group_missing_part1()} &quot;{selectedGroupId}&quot;
								{syssettings_selected_group_missing_part2()}
							</p>
							{#if availableGroups[0]}
								<Button
									variant="tertiary"
									type="button"
									onclick={() => selectGroup(availableGroups[0].id)}
								>
									{syssettings_open()}
									{availableGroups[0].name}
								</Button>
							{/if}
						</div>
					</AdminCard>
				{:else}
					<AdminCard class="p-6" data-testid="system-settings-group-unselected">
						<p class="text-center text-(--admin-text-muted)">{syssettings_select_group()}</p>
					</AdminCard>
				{/if}
			</div>

			<!-- Multi-Tenancy migration — only on Enterprise Scaling & CDN panel -->
			{#if activeGroup?.id === 'scaling'}
				<AdminCard class="p-4 md:p-6" data-testid="system-settings-mt-migration">
					<div
						class="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
					>
						<div class="flex min-w-0 items-start gap-3">
							<iconify-icon
								icon="mdi:server-network"
								width="22"
								class="mt-0.5 shrink-0 text-tertiary-600 dark:text-primary-400"
								aria-hidden="true"
							></iconify-icon>
							<div class="min-w-0">
								<h2 class="text-lg font-semibold">{syssettings_mt_heading()}</h2>
								<p class="text-sm text-(--admin-text-muted)">{syssettings_mt_intro()}</p>
							</div>
						</div>

						<div class="flex items-center gap-2 shrink-0">
							<Toggle
								value={structureInfo?.isMultiTenant ?? (page.data.isMultiTenant as boolean)}
								disabled={isTogglingMt || isMigrating || !hydration.hydrated}
								label="Multi-Tenant Mode"
								onToggle={(val) => handleToggleMultiTenant(val)}
								data-testid="system-settings-mt-toggle"
							/>
						</div>
					</div>

					{#if migrationResult}
						<div
							class="mb-4"
							role="status"
							aria-live="polite"
							data-testid="system-settings-migration-status"
						>
							<Alert variant={migrationResult.success ? 'success' : 'error'}>
								<p class="font-semibold">
									{migrationResult.success ? '\u2705' : '\u274c'}
									{migrationResult.message || migrationResult.error}
								</p>
								{#if migrationResult.details}
									<ul class="mt-2 list-inside list-disc text-sm opacity-90">
										<li>
											{syssettings_collections_moved()}
											{migrationResult.details.collectionsMoved}
										</li>
										<li>{syssettings_media_moved()} {migrationResult.details.mediaFilesMoved}</li>
										<li>
											{syssettings_db_updated()}
											{migrationResult.details.mediaRecordsUpdated}
										</li>
										{#if migrationResult.details.warnings.length > 0}
											<li>
												{syssettings_warnings()}
												{migrationResult.details.warnings.join(', ')}
											</li>
										{/if}
									</ul>
								{/if}
							</Alert>
						</div>
					{/if}

					{#if structureInfo}
						<div
							class="mb-4 text-sm"
							data-testid="system-settings-structure-info"
							role="status"
							aria-live="polite"
						>
							<p>
								{syssettings_mode()}
								<strong>{structureInfo.isMultiTenant ? 'Multi-Tenant' : 'Single-Tenant'}</strong>
							</p>
							{#if structureInfo.warnings && structureInfo.warnings.length > 0}
								<div class="mt-2 rounded bg-warning-500/10 p-3 text-warning-500">
									{#each structureInfo.warnings as w, i (i)}
										<p class="text-xs">{'\u26a0\ufe0f'} {w}</p>
									{/each}
								</div>
							{/if}
						</div>
					{/if}

					<div class="flex flex-col sm:flex-row sm:flex-wrap gap-3">
						<!-- Disabled in the server HTML: `onclick` only exists after hydration. -->
						<Button
							variant="tertiary"
							type="button"
							disabled={isMigrating || !hydration.hydrated}
							onclick={checkStructure}
							data-testid="system-settings-check-structure"
							class="w-full sm:w-auto"
						>
							<iconify-icon
								icon="mdi:refresh"
								width="16"
								class={isMigrating ? 'animate-spin' : ''}
							></iconify-icon>
							<span>{syssettings_check_structure()}</span>
						</Button>

						{#if structureInfo?.needsMigration}
							<Button
								variant="warning"
								type="button"
								disabled={isMigrating}
								onclick={runMigration}
								data-testid="system-settings-run-migration"
								class="w-full sm:w-auto"
							>
								<iconify-icon
									icon="mdi:swap-horizontal-bold"
									width="16"
									class={isMigrating ? 'animate-spin' : ''}
								></iconify-icon>
								<span>{isMigrating ? 'Migrating...' : 'Migrate Now'}</span>
							</Button>
						{/if}
					</div>
				</AdminCard>
			{/if}
		</div>
	</div>
</AdminPageShell>
