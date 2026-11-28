<!--
@files src/routes/(app)/config/automations/+page.svelte
@component
**Automation Management Page**
Lists all configured workflow automations with status, trigger, and operation summaries.
-->

<script lang="ts">
	import { untrack } from 'svelte';
	import type { AutomationFlow } from '@src/services/background/automation/types';
	import { AUTOMATION_EVENTS } from '@src/services/background/automation/types';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { showConfirm } from '@utils/modal.svelte';
	import { unwrapList } from '@utils/http-client';
	import { formatDate } from '@utils/format-date';
	import { slide } from 'svelte/transition';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import Input from '@components/ui/input.svelte';
	import Loader from '@components/ui/loader.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import {
		automations_activate_selected,
		automations_activate_selected_aria,
		automations_delete_selected,
		automations_delete_selected_aria,
		automations_delete_aria,
		automations_duplicate_aria,
		automations_duplicate_title,
		automations_edit_aria,
		automations_edit_title,
		automations_empty_cta,
		automations_empty_example,
		automations_empty_intro,
		automations_empty_title,
		automations_errors,
		automations_last_triggered,
		automations_loading,
		automations_new,
		automations_no_match,
		automations_pause_selected,
		automations_pause_selected_aria,
		automations_search_aria,
		automations_search_placeholder,
		automations_selected,
		automations_test_aria,
		automations_test_title,
		automations_title,
		automations_total_runs,
		automations_view_aria,
		automation_paused,
		button_delete,
		common_active
	} from '@src/paraglide/messages';
	import {
		deleteAutomation,
		listAutomations,
		testAutomation,
		updateAutomation
	} from './automations-api';

	let { data } = $props();

	let flows: AutomationFlow[] = $state(untrack(() => data.flows));
	let isLoading = $state(false);
	let searchQuery = $state('');
	let selectedIds: string[] = $state([]);

	let filteredFlows = $derived(
		flows.filter(
			(f) =>
				f.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
				f.description?.toLowerCase().includes(searchQuery.toLowerCase())
		)
	);

	let allSelected = $derived(
		filteredFlows.length > 0 && selectedIds.length === filteredFlows.length
	);
	let someSelected = $derived(selectedIds.length > 0 && selectedIds.length < filteredFlows.length);

	async function loadFlows() {
		isLoading = true;
		try {
			const result = await listAutomations();
			if (result.success) {
				flows = unwrapList<AutomationFlow>(result);
			} else {
				toast.error(result.error || result.message || 'Failed to load automations');
			}
		} catch (_err) {
			toast.error('Error loading automations');
		} finally {
			isLoading = false;
		}
	}

	async function toggleFlow(flow: AutomationFlow) {
		try {
			const result = await updateAutomation(flow.id, { active: !flow.active });
			if (result.success) {
				toast.success(`Automation ${!flow.active ? 'activated' : 'paused'}`);
				await loadFlows();
			}
		} catch (_err) {
			toast.error('Error toggling automation');
		}
	}

	function deleteFlow(flow: AutomationFlow) {
		showConfirm({
			title: 'Delete Automation',
			body: `Are you sure you want to delete <strong>${flow.name}</strong>?`,
			onConfirm: async () => {
				try {
					const result = await deleteAutomation(flow.id);
					if (result.success) {
						toast.success('Automation deleted');
						await loadFlows();
					}
				} catch {
					toast.error('Error deleting automation');
				}
			}
		});
	}

	async function testFlow(flow: AutomationFlow) {
		toast.info(`Executing test run for "${flow.name}"...`);
		try {
			const result = await testAutomation(flow.id);
			const data = (result as { data?: { status?: string; duration?: number } }).data;
			if (result.success && data?.status === 'success') {
				toast.success(`Test successful (${data.duration}ms)`);
			} else {
				toast.error(result.error || result.message || 'Test failed');
			}
		} catch (_err) {
			toast.error('Error testing automation');
		}
	}

	function getTriggerIcon(flow: AutomationFlow) {
		if (flow.trigger.type === 'event') {
			const firstEvent = flow.trigger.events?.[0];
			return AUTOMATION_EVENTS.find((e) => e.event === firstEvent)?.icon || 'mdi:flash';
		}
		return flow.trigger.type === 'schedule' ? 'mdi:clock-outline' : 'mdi:gesture-tap';
	}

	function getTriggerLabel(flow: AutomationFlow) {
		if (flow.trigger.type === 'event') {
			const count = flow.trigger.events?.length || 0;
			return count === 1 ? flow.trigger.events?.[0] : `${count} Events`;
		}
		return flow.trigger.type === 'schedule' ? 'Schedule' : 'Manual';
	}

	function getOperationsSummary(flow: AutomationFlow) {
		if (!flow.operations.length) return 'No operations';
		const types = flow.operations.map((op) => op.type);
		const uniqueTypes = [...new Set(types)];
		if (uniqueTypes.length === 1) return `${flow.operations.length} ${uniqueTypes[0]} ops`;
		return `${flow.operations.length} operations`;
	}

	function toggleSelect(id: string) {
		if (selectedIds.includes(id)) {
			selectedIds = selectedIds.filter((i) => i !== id);
		} else {
			selectedIds = [...selectedIds, id];
		}
	}

	function toggleSelectAll() {
		if (allSelected) {
			selectedIds = [];
		} else {
			selectedIds = filteredFlows.map((f) => f.id);
		}
	}

	async function bulkToggle(active: boolean) {
		toast.info(`${active ? 'Activating' : 'Pausing'} ${selectedIds.length} automations...`);
		for (const id of selectedIds) {
			await updateAutomation(id, { active });
		}
		toast.success('Bulk update complete');
		selectedIds = [];
		await loadFlows();
	}

	function bulkDelete() {
		const count = selectedIds.length;
		showConfirm({
			title: 'Delete Automations',
			body: `Delete <strong>${count}</strong> selected automation${count === 1 ? '' : 's'}? This cannot be undone.`,
			onConfirm: async () => {
				for (const id of selectedIds) {
					await deleteAutomation(id);
				}
				toast.success('Bulk delete complete');
				selectedIds = [];
				await loadFlows();
			}
		});
	}

	function timeAgo(dateStr: string | undefined) {
		if (!dateStr) return 'Never';
		const date = new Date(dateStr);
		const now = new Date();
		const diff = (now.getTime() - date.getTime()) / 1000;
		if (diff < 60) return 'Just now';
		if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
		if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
		return formatDate(date);
	}
</script>

<AdminPageShell
	title={automations_title()}
	icon="mdi:robot-outline"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
	spaceY="4"
	showBackButton={true}
	backUrl="/config"
>
	<div
		data-testid="automations-page"
		class="min-h-0 flex-1 overflow-y-auto space-y-2.5 sm:space-y-4 pt-2 pb-4 pe-0.5"
	>
		<!-- Search & Bulk Actions -->
		<AdminCard
			class="space-y-2 sm:space-y-4 border border-surface-500/30 bg-white p-2.5 sm:p-5 shadow-sm backdrop-blur-md dark:border-surface-500/40 dark:bg-surface-900/50"
		>
			<div class="flex flex-col md:flex-row items-center gap-2 sm:gap-4">
				<div class="relative flex-1 w-full">
					<iconify-icon
						icon="mdi:magnify"
						class="pointer-events-none absolute inset-s-3 top-1/2 z-10 -translate-y-1/2 opacity-40"
					></iconify-icon>
					<Input
						type="search"
						bind:value={searchQuery}
						placeholder={automations_search_placeholder()}
						aria-label={automations_search_aria()}
						class="ps-10 w-full"
						data-testid="automations-search"
					/>
				</div>

				<div class="flex items-center gap-2 w-full md:w-auto">
					<div
						class="flex items-center gap-2 px-1 py-1 sm:px-3 sm:py-2 me-auto"
						data-testid="automations-select-all"
					>
						<Checkbox
							checked={allSelected ? true : someSelected ? 'indeterminate' : false}
							onchange={toggleSelectAll}
							label="Select All"
							size="sm"
						/>
					</div>

					{#if selectedIds.length > 0}
						<div
							class="flex items-center gap-1"
							transition:slide={{ axis: 'x' }}
							data-testid="automations-bulk-actions"
						>
							<span class="text-xs font-bold me-2"
								>{selectedIds.length} {automations_selected()}</span
							>
							<Button
								variant="surface"
								onclick={() => bulkToggle(true)}
								title={automations_activate_selected()}
								aria-label={automations_activate_selected_aria()}
								size="sm"
								data-testid="automations-bulk-activate"
							>
								<iconify-icon icon="mdi:play" class="text-success-600"></iconify-icon>
							</Button>
							<Button
								variant="surface"
								onclick={() => bulkToggle(false)}
								title={automations_pause_selected()}
								aria-label={automations_pause_selected_aria()}
								size="sm"
								data-testid="automations-bulk-pause"
							>
								<iconify-icon icon="mdi:pause" class="text-warning-600"></iconify-icon>
							</Button>
							<Button
								variant="error"
								onclick={bulkDelete}
								title={automations_delete_selected()}
								aria-label={automations_delete_selected_aria()}
								size="sm"
								data-testid="automations-bulk-delete"
							>
								<iconify-icon icon="mdi:trash-can-outline"></iconify-icon>
							</Button>
						</div>
					{/if}
				</div>
			</div>
		</AdminCard>

		{#if isLoading}
			<AdminCard
				class="border border-surface-500/30 bg-white p-6 shadow-sm backdrop-blur-md dark:border-surface-500/40 dark:bg-surface-900/50"
				data-testid="automations-loading"
			>
				<div class="flex flex-col items-center justify-center gap-4 py-20 grayscale opacity-50">
					<Loader
						variant="circle"
						width="size-16"
						height="size-16"
						ariaLabel="Loading automations"
					/>
					<p>{automations_loading()}</p>
				</div>
			</AdminCard>
		{:else if flows.length === 0}
			<AdminCard
				class="border-2 border-dashed border-surface-500/30 bg-white p-12 text-center shadow-sm backdrop-blur-md dark:border-surface-500/40 dark:bg-surface-900/50"
				data-testid="automations-empty"
			>
				<iconify-icon
					icon="mdi:robot-off-outline"
					width="64"
					height="64"
					class="text-tertiary-500 dark:text-primary-500"
				></iconify-icon>
				<h3 class="h3 font-bold">{automations_empty_title()}</h3>
				<p class="mb-2 opacity-60">{automations_empty_intro()}</p>
				<p class="mb-6 text-sm text-surface-600 dark:text-surface-400">
					{automations_empty_example()}
				</p>
				<Button
					variant="primary"
					href="/config/automations/new"
					data-sveltekit-preload-data="hover"
					data-preload="hover"
					data-testid="automations-empty-cta"
				>
					<iconify-icon icon="mdi:plus"></iconify-icon>
					{automations_empty_cta()}
				</Button>
			</AdminCard>
		{:else}
			<AdminCard
				class="space-y-4 border border-surface-500/30 bg-white p-6 shadow-sm backdrop-blur-md dark:border-surface-500/40 dark:bg-surface-900/50"
				data-testid="automations-list"
			>
				<div class="grid gap-4">
					{#each filteredFlows as flow (flow.id)}
						<div
							class:opacity-50={!flow.active}
							transition:slide
							data-testid={`automation-card-${flow.id}`}
							data-automation-name={flow.name}
						>
							<AdminCard
								class="flex items-center gap-4 border border-surface-500/30 bg-surface-500/10 p-4 transition-all duration-200 hover:border-tertiary-500 dark:border-primary-600 dark:bg-surface-800"
							>
								<!-- Checkbox -->
								<div class="shrink-0">
									<Checkbox
										checked={selectedIds.includes(flow.id)}
										onchange={() => toggleSelect(flow.id)}
										label={`Select ${flow.name}`}
										size="sm"
									/>
								</div>

								<div
									class="flex flex-col md:flex-row items-start md:items-center gap-4 flex-1 min-w-0"
								>
									<!-- Icon & Status -->
									<div class="flex items-center gap-3 flex-1 min-w-0">
										<div
											class="shrink-0 w-10 h-10 rounded flex items-center justify-center {flow.active
												? 'bg-primary-500/10'
												: ''}"
											class:dark:bg-primary-900={flow.active}
											class:bg-surface-200={!flow.active}
											class:dark:bg-surface-700={!flow.active}
										>
											<iconify-icon
												icon={getTriggerIcon(flow)}
												class="text-xl"
												class:text-tertiary-600={flow.active}
												class:dark:text-primary-600={flow.active}
												class:dark:text-primary-500={flow.active}
											></iconify-icon>
										</div>

										<div class="flex-1 min-w-0">
											<div class="flex items-center gap-2 mb-0.5">
												<a
													aria-label={automations_view_aria()}
													class="font-bold text-lg truncate hover:text-tertiary-600 dark:text-primary-600 transition-colors text-start"
													href={`/config/automations/${flow.id}`}
													data-sveltekit-preload-data="hover"
												>
													{flow.name}
												</a>
												{#if flow.active}
													<Badge variant="success" size="sm" class="uppercase"
														>{common_active()}</Badge
													>
												{:else}
													<Badge preset="tonal" color="surface" size="sm" class="uppercase"
														>{automation_paused()}</Badge
													>
												{/if}
												{#if (flow.failureCount ?? 0) > 0}
													<Badge variant="error" size="sm"
														>{flow.failureCount} {automations_errors()}</Badge
													>
												{/if}
											</div>

											{#if flow.description}
												<p class="text-xs opacity-60 truncate mb-1">{flow.description}</p>
											{/if}

											<!-- Trigger & Operations Summary -->
											<div class="flex flex-wrap items-center gap-2 text-xs">
												<Badge preset="tonal" color="primary">
													<iconify-icon icon={getTriggerIcon(flow)} class="text-sm"></iconify-icon>
													{getTriggerLabel(flow)}
												</Badge>
												<iconify-icon icon="mdi:arrow-right" class="text-sm opacity-40"
												></iconify-icon>
												<Badge preset="tonal" color="secondary" class="truncate max-w-75">
													{getOperationsSummary(flow)}
												</Badge>
											</div>
										</div>
									</div>

									<!-- Stats & Actions -->
									<div
										class="flex items-center gap-4 w-full md:w-auto mt-2 md:mt-0 pt-4 md:pt-0 border-t md:border-t-0 border-(--admin-border-default)"
									>
										<!-- Stats -->
										<div class="hidden lg:flex items-center gap-4 text-xs opacity-60 me-4">
											<span title={automations_total_runs()}>
												<iconify-icon icon="mdi:play-circle-outline"></iconify-icon>
												{flow.triggerCount ?? 0}
											</span>
											<span title={automations_last_triggered()}>
												<iconify-icon icon="mdi:clock-outline"></iconify-icon>
												{timeAgo(flow.lastTriggered)}
											</span>
										</div>

										<!-- Action buttons -->
										<div class="flex items-center gap-1">
											<Button
												variant="surface"
												onclick={() => testFlow(flow)}
												title={automations_test_title()}
												aria-label={automations_test_aria()}
												size="sm"
											>
												<iconify-icon icon="mdi:play-outline"></iconify-icon>
											</Button>
											<Button
												variant="surface"
												onclick={() => toggleFlow(flow)}
												title={flow.active ? 'Pause' : 'Activate'}
												aria-label={flow.active ? 'Pause automation' : 'Activate automation'}
												size="sm"
											>
												<iconify-icon icon={flow.active ? 'mdi:pause' : 'mdi:play'}></iconify-icon>
											</Button>
											<Button
												variant="secondary"
												size="sm"
												href={`/config/automations/${flow.id}`}
												title={automations_edit_title()}
												aria-label={automations_edit_aria()}
												data-sveltekit-preload-data="hover"
												class="p-0! min-w-0"
											>
												<iconify-icon icon="mdi:pencil-outline"></iconify-icon>
											</Button>
											<Button
												variant="secondary"
												size="sm"
												href={`/config/automations/${flow.id}?duplicate=true`}
												title={automations_duplicate_title()}
												aria-label={automations_duplicate_aria()}
												data-sveltekit-preload-data="hover"
												class="p-0! min-w-0"
											>
												<iconify-icon icon="mdi:content-copy"></iconify-icon>
											</Button>
											<Button
												variant="error"
												onclick={() => deleteFlow(flow)}
												title={button_delete()}
												aria-label={automations_delete_aria()}
												size="sm"
												data-testid="automation-delete"
											>
												<iconify-icon icon="mdi:trash-can-outline"></iconify-icon>
											</Button>
										</div>
									</div>
								</div>
							</AdminCard>
						</div>
					{:else}
						<p
							class="text-center text-surface-600 dark:text-surface-400 py-8"
							data-testid="automations-search-empty"
						>
							{automations_no_match()}
						</p>
					{/each}
				</div>
			</AdminCard>
		{/if}
	</div>

	<StickyActions>
		<div class="flex w-full items-center justify-center sm:justify-end">
			<Button
				variant="primary"
				href="/config/automations/new"
				leadingIcon="mdi:plus"
				data-sveltekit-preload-data="hover"
				data-preload="hover"
				data-testid="automations-new"
				class="w-full sm:w-auto h-9 sm:h-10 justify-center"
			>
				{automations_new()}
			</Button>
		</div>
	</StickyActions>
</AdminPageShell>
