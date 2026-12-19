<!--
@file src/routes/(app)/config/access-management/+page.svelte
@component
**This page manages the Access Management system, including roles and permissions**

@example
<AccessManagement />

### Props
- `roleData`: An object containing role data, including the current admin role and available roles.

### Features
- Navigate between permissions, roles, and admin role management tabs
- View and manage system permissions
- Assign roles and permissions to users
- Reset restores the last-saved role snapshot (not the stale page load)
- A confirmed unsaved-changes prompt resumes the cancelled destination
-->

<script lang="ts">
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import AdminSaveBar from '@components/ui/admin-save-bar.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import Tabs from '@components/ui/tabs';
	import {
		access_permissions_role_all,
		access_reset,
		access_reset_changes_aria,
		access_save_all_aria,
		access_save_count,
		access_saving,
		access_title,
		access_tab_admin,
		access_tab_matrix,
		access_tab_sso,
		access_tab_website_tokens,
		button_retry,
		dashboard_widget_failed_load,
		system_permission,
		system_roles,
		unsaved_changes_title
	} from '@src/paraglide/messages';
	// Default tab (`Permissions`) stays statically imported so SSR renders the
	// table immediately with zero loading flash; heavy inactive tabs (`WebsiteTokens`,
	// `SsoProviders`) lazy-load on demand and warm on tab hover.
	import AdminRole from './admin-role.svelte';
	import Permissions from './permissions.svelte';
	import Roles from './roles.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import { fetchApi } from '@utils/http-client';

	const loadWebsiteTokens = memoizeLazyLoader(() => import('./website-tokens.svelte'));
	const loadSsoProviders = memoizeLazyLoader(() => import('./sso-providers.svelte'));
	const loadAccessMatrix = memoizeLazyLoader(() => import('./access-matrix.svelte'));
	import { globalLoadingStore, loadingOperations } from '@src/stores/loading-store.svelte.ts';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { logger } from '@utils/logger';
	import { deepClone } from '@utils/native-utils';
	import { page } from '$app/state';
	import { beforeNavigate } from '$app/navigation';
	import { untrack } from 'svelte';
	import { modalState } from '@utils/modal.svelte';
	import Button from '@components/ui/button.svelte';

	// Use $state for local component state
	let currentTab = $state('0'); // Initial tab set to string '0' for Tabs component

	// Two role lists, never more: the canonical draft every tab writes into via
	// `setRoleData`, and the last-saved snapshot Reset restores. The snapshot is
	// deliberately separate from `page.data.roles` — page data is captured once at
	// load, so a Reset after a successful save must not fall back to it (audit F03).
	// `deepClone`/`$state.snapshot` keep the lists from aliasing each other.
	let savedRoles = deepClone(page.data.roles ?? []);
	let rolesData = $state(untrack(() => deepClone(page.data.roles ?? []))); // Renamed from `roles` to `rolesData` for clarity with internal `roles` in sub-components

	// Bumped whenever the draft is replaced from the snapshot (Reset) or promoted
	// to it (save). The Roles view derives its rows from `rolesData`, but its
	// modification bookkeeping is event-based — the epoch tells it to drop the
	// entries that described the previous draft.
	let draftEpoch = $state(0);

	// Admin role hint shown in the tab strip (permissions tab). The tab body no
	// longer repeats the page title, so this is the only "admin is implicit" note.
	const adminRole = $derived(
		(rolesData as { name?: string; isAdmin?: boolean }[] | undefined)?.find((role) => role.isAdmin)
	);

	// Track the number of modified permissions/roles for the "Save" button
	let modifiedCount = $state(0);
	let hasModifiedChanges = $state(false);
	let isSaving = $state(false);
	let saveError = $state<string | null>(null);

	const LEAVE_ACCESS_MESSAGE =
		'You have unsaved changes in the Access Management configuration. Are you sure you want to leave this page?';

	// Function to update the roles data from child components
	const setRoleData = (data: any) => {
		rolesData = data;
		hasModifiedChanges = true; // Any change from children marks the page as modified
		saveError = null;
	};

	// Function to update the count of modified items (e.g., permissions, roles)
	const updateModifiedCount = (count: number) => {
		modifiedCount = count;
		hasModifiedChanges = count > 0;
	};

	const saveAllChanges = async () => {
		if (isSaving || !hasModifiedChanges) return;
		isSaving = true;
		saveError = null;

		try {
			await globalLoadingStore.withLoading(
				loadingOperations.configSave,
				async () => {
					try {
						// Shared mutation client — CSRF attached automatically (Testing 2026)
						// Uses /api/user/update-roles which calls cms.auth.updateRoles() for
						// full role/permission persistence with validation.
						const result = await fetchApi('/api/user/update-roles', {
							method: 'POST',
							body: JSON.stringify(rolesData)
						});

						if (result.success) {
							// Promote the accepted draft to the new baseline so a later Reset
							// restores what is actually persisted.
							savedRoles = $state.snapshot(rolesData);
							draftEpoch += 1;
							toast.success('Configuration updated successfully!');
							hasModifiedChanges = false;
							modifiedCount = 0;
							saveError = null;
						} else if (result.code === 'HTTP_304') {
							toast.info('No changes detected, configuration not updated.');
							saveError = null;
						} else {
							const errorMessage = `Error updating configuration: ${result.message || result.error || 'unknown'}`;
							saveError = errorMessage;
							toast.error(errorMessage);
						}
					} catch (error) {
						logger.error('Network error during save:', error);
						const errorMessage = 'Network error occurred while updating configuration.';
						saveError = errorMessage;
						toast.error(errorMessage);
					}
				},
				'Saving access control configuration'
			);
		} finally {
			isSaving = false;
		}
	};

	const resetChanges = () => {
		rolesData = deepClone(savedRoles);
		hasModifiedChanges = false;
		modifiedCount = 0;
		saveError = null;
		draftEpoch += 1;
		toast.info('Changes have been reset.');
	};

	// Keep modal-open navigation guard while AdminSaveBar owns dirty leave + beforeunload guards.
	beforeNavigate((nav) => {
		if (!modalState.isOpen) return;
		nav.cancel();
		toast.warning('Please close the edit modal before navigating away.');
	});
</script>

<AdminPageShell
	title={access_title()}
	icon="mdi:shield-account-outline"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
>
	<Tabs
		value={currentTab}
		onValueChange={(e) => (currentTab = e.value)}
		class="flex min-h-0 flex-1 flex-col"
	>
		<!-- Tabs outside AdminCard, directly under PageTitle -->
		<div
			data-testid="access-mgmt-tabs"
			class="-mt-3 sm:-mt-1 shrink-0 border-b border-(--admin-border-default) px-2"
		>
			<Tabs.List class="overflow-x-auto">
				<Tabs.Trigger
					value="0"
					data-testid="access-tab-permissions"
					aria-current={currentTab === '0' ? 'page' : undefined}
				>
					<iconify-icon icon="mdi:shield-lock-outline" width="18" height="18" aria-hidden="true"
					></iconify-icon>
					{system_permission()}
				</Tabs.Trigger>
				<Tabs.Trigger
					value="1"
					data-testid="access-tab-roles"
					aria-current={currentTab === '1' ? 'page' : undefined}
				>
					<iconify-icon icon="mdi:account-group" width="18" height="18" aria-hidden="true"
					></iconify-icon>
					{system_roles()}
				</Tabs.Trigger>
				<Tabs.Trigger
					value="2"
					data-testid="access-tab-admin"
					aria-current={currentTab === '2' ? 'page' : undefined}
				>
					<iconify-icon icon="mdi:account-cog" width="18" height="18" aria-hidden="true"
					></iconify-icon>
					{access_tab_admin()}
				</Tabs.Trigger>
				<Tabs.Trigger
					value="3"
					data-testid="access-tab-tokens"
					aria-current={currentTab === '3' ? 'page' : undefined}
					onpointerenter={() => void loadWebsiteTokens()}
					onfocus={() => void loadWebsiteTokens()}
				>
					<iconify-icon icon="mdi:web" width="18" height="18" aria-hidden="true"></iconify-icon>
					{access_tab_website_tokens()}
				</Tabs.Trigger>
				<Tabs.Trigger
					value="4"
					data-testid="access-tab-sso"
					aria-current={currentTab === '4' ? 'page' : undefined}
					onpointerenter={() => void loadSsoProviders()}
					onfocus={() => void loadSsoProviders()}
				>
					<iconify-icon icon="mdi:shield-key-outline" width="18" height="18" aria-hidden="true"
					></iconify-icon>
					{access_tab_sso()}
				</Tabs.Trigger>
				<Tabs.Trigger
					value="5"
					data-testid="access-tab-matrix"
					aria-current={currentTab === '5' ? 'page' : undefined}
					onpointerenter={() => void loadAccessMatrix()}
					onfocus={() => void loadAccessMatrix()}
				>
					<iconify-icon icon="mdi:table-lock" width="18" height="18" aria-hidden="true"
					></iconify-icon>
					{access_tab_matrix()}
				</Tabs.Trigger>

				<!-- Admin-role hint lives in the tab strip: as a centered row inside
				     the permissions tab it duplicated the page title block and pushed
				     the table down. -->
				{#if currentTab === '0' && adminRole}
					<span
						class="ms-auto hidden shrink-0 self-center whitespace-nowrap px-2 text-xs text-(--admin-text-muted) lg:inline"
						data-testid="access-permissions-admin-hint"
					>
						<span class="font-extrabold text-error-600 dark:text-error-100" aria-hidden="true">
							*
						</span>
						<span class="font-semibold text-tertiary-600 dark:text-primary-400">
							{adminRole.name}
						</span>
						{access_permissions_role_all()}
					</span>
				{/if}
			</Tabs.List>
		</div>

		<!-- Scrollable content area -->
		<div class="min-h-0 flex-1 overflow-y-auto pt-1.5 sm:pt-2 pb-4 pe-0.5">
			<AdminCard
				class="overflow-visible! border border-(--admin-border-default) bg-(--admin-bg-card) backdrop-blur-md shadow-xs"
				data-testid="access-mgmt-page"
			>
				<Tabs.Content value="0">
					<div class="p-0 sm:p-2">
						{#if currentTab === '0'}
							<Permissions roleData={rolesData} {setRoleData} {updateModifiedCount} {draftEpoch} />
						{/if}
					</div>
				</Tabs.Content>
				<Tabs.Content value="1">
					<div class="p-1.5 sm:p-2">
						{#if currentTab === '1'}
							<Roles
								roleData={rolesData}
								{setRoleData}
								{updateModifiedCount}
								{draftEpoch}
								permissions={page.data.permissions}
							/>
						{/if}
					</div>
				</Tabs.Content>
				<Tabs.Content value="2">
					<div class="p-1.5 sm:p-2">
						{#if currentTab === '2'}
							<AdminRole roleData={rolesData} {setRoleData} />
						{/if}
					</div>
				</Tabs.Content>
				<Tabs.Content value="3">
					<div class="p-1.5 sm:p-2">
						{#if currentTab === '3'}
							<svelte:boundary>
								{#await loadWebsiteTokens() then { default: WebsiteTokens }}
									<WebsiteTokens permissions={page.data.permissions} />
								{/await}
								{#snippet failed(_error, reset)}
									<div
										class="flex flex-col items-center justify-center gap-3 rounded-lg border border-error-500/30 bg-error-500/10 p-6 text-center"
										role="alert"
									>
										<p class="text-sm text-(--admin-text-body)">
											{dashboard_widget_failed_load({ component: access_tab_website_tokens() })}
										</p>
										<Button variant="surface" size="sm" onclick={reset}>{button_retry()}</Button>
									</div>
								{/snippet}
							</svelte:boundary>
						{/if}
					</div>
				</Tabs.Content>
				<Tabs.Content value="4">
					<div class="p-1.5 sm:p-2">
						{#if currentTab === '4'}
							<svelte:boundary>
								{#await loadSsoProviders() then { default: SsoProviders }}
									<SsoProviders availableRoles={rolesData} />
								{/await}
								{#snippet failed(_error, reset)}
									<div
										class="flex flex-col items-center justify-center gap-3 rounded-lg border border-error-500/30 bg-error-500/10 p-6 text-center"
										role="alert"
									>
										<p class="text-sm text-(--admin-text-body)">
											{dashboard_widget_failed_load({ component: access_tab_sso() })}
										</p>
										<Button variant="surface" size="sm" onclick={reset}>{button_retry()}</Button>
									</div>
								{/snippet}
							</svelte:boundary>
						{/if}
					</div>
				</Tabs.Content>
				<Tabs.Content value="5">
					<div class="p-1.5 sm:p-2">
						{#if currentTab === '5'}
							<svelte:boundary>
								{#await loadAccessMatrix() then { default: AccessMatrix }}
									<AccessMatrix roleData={rolesData} {setRoleData} />
								{/await}
								{#snippet failed(_error, reset)}
									<div
										class="flex flex-col items-center justify-center gap-3 rounded-lg border border-error-500/30 bg-error-500/10 p-6 text-center"
										role="alert"
									>
										<p class="text-sm text-(--admin-text-body)">
											{dashboard_widget_failed_load({ component: access_tab_matrix() })}
										</p>
										<Button variant="surface" size="sm" onclick={reset}>{button_retry()}</Button>
									</div>
								{/snippet}
							</svelte:boundary>
						{/if}
					</div>
				</Tabs.Content>
			</AdminCard>
		</div>
	</Tabs>

	<AdminSaveBar
		dirty={hasModifiedChanges}
		saving={isSaving}
		sticky={false}
		errorMessage={saveError}
		summary={unsaved_changes_title()}
		saveLabel={isSaving ? access_saving() : access_save_count({ count: modifiedCount })}
		discardLabel={access_reset()}
		leaveTitle={unsaved_changes_title()}
		leaveMessage={LEAVE_ACCESS_MESSAGE}
		guardNavigation={!modalState.isOpen}
		onSave={saveAllChanges}
		onDiscard={resetChanges}
		testId="access-mgmt-save-bar"
		saveTestId="access-mgmt-save-bar-save"
		discardTestId="access-mgmt-save-bar-discard"
		class="mt-1.5"
	/>

	<StickyActions>
		<div
			data-testid="access-mgmt-actions"
			class="flex w-full items-center justify-center sm:justify-end gap-2"
		>
			<Button
				variant="ghost"
				onclick={resetChanges}
				aria-label={access_reset_changes_aria()}
				data-testid="access-mgmt-reset"
				disabled={!hasModifiedChanges || isSaving || globalLoadingStore.isLoading}
				class="h-9 sm:h-10 font-semibold text-(--admin-text-muted) shadow-xs"
			>
				{access_reset()}
			</Button>

			<Button
				variant="primary"
				onclick={saveAllChanges}
				aria-label={access_save_all_aria()}
				data-testid="access-mgmt-save"
				disabled={!hasModifiedChanges || isSaving || globalLoadingStore.isLoading}
				class="h-9 sm:h-10 font-semibold shadow-xs"
			>
				{#if isSaving || globalLoadingStore.isLoadingReason(loadingOperations.configSave)}
					{access_saving()}
				{:else}
					{access_save_count({ count: modifiedCount })}
				{/if}
			</Button>
		</div>
	</StickyActions>
</AdminPageShell>
