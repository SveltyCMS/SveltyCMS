<!--
@file src/components/collection-display/workflow-actions.svelte
@component Workflow Transition Controls for Content Entries
 -->
<script lang="ts">
	import { logger } from '@utils/logger';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { createAsyncResource } from '@utils/async-resource.svelte';
	import { slide } from 'svelte/transition';
	import type { WorkflowDefinition, WorkflowInstance } from '@src/types/workflow-types';
	import Button from '@components/ui/button.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import { formatDate } from '@utils/format-date';

	interface Props {
		collectionId: string;
		entryId: string;
	}

	const { collectionId, entryId }: Props = $props();

	let instanceOverride = $state<WorkflowInstance | null>(null);
	let transitioning = $state(false);
	let comment = $state('');
	let showComment = $state(false);
	let selectedTargetStateId = $state('');

	const workflowResource = createAsyncResource(
		() => (collectionId && entryId ? { collectionId, entryId } : null),
		async ({ collectionId: cid, entryId: eid }, signal) => {
			instanceOverride = null;
			const [wfRes, instRes] = await Promise.all([
				fetch(`/api/workflows?collectionId=${encodeURIComponent(cid)}`, { signal }),
				fetch(`/api/workflows?entryId=${encodeURIComponent(eid)}`, { signal })
			]);
			const [wfData, instData] = await Promise.all([wfRes.json(), instRes.json()]);
			return {
				workflow: wfData.success ? (wfData.data as WorkflowDefinition) : null,
				instance: instData.success ? (instData.data as WorkflowInstance) : null
			};
		},
		{
			onError: (err) => logger.error('Failed to load workflow data:', err)
		}
	);

	const workflow = $derived(workflowResource.data?.workflow ?? null);
	const instance = $derived(instanceOverride ?? workflowResource.data?.instance ?? null);
	const loading = $derived(workflowResource.loading || transitioning);

	async function triggerTransition(targetStateId: string) {
		transitioning = true;
		try {
			const res = await fetch('/api/workflows', {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({
					entryId,
					targetStateId,
					comment
				})
			});

			const data = await res.json();
			if (data.success) {
				instanceOverride = data.data;
				toast.success('State transitioned successfully');
				showComment = false;
				comment = '';
			} else {
				toast.error(data.message || 'Transition failed');
			}
		} catch (err) {
			logger.debug('Workflow transition network error:', err);
			toast.error('Network error during transition');
		} finally {
			transitioning = false;
		}
	}

	const currentState = $derived.by(() => {
		const currentInstance = instance;
		if (!currentInstance || !workflow) return null;
		return workflow.states.find((s) => s.id === currentInstance.currentState) || null;
	});

	const availableTransitions = $derived.by(() => {
		const currentInstance = instance;
		if (!currentInstance || !workflow) return [];
		return workflow.transitions.filter((t) => t.from === currentInstance.currentState);
	});
</script>

{#if !loading && workflow}
	<AdminCard class="p-4 border border-(--admin-border-default) shadow-sm space-y-4">
		<div class="flex items-center justify-between">
			<div class="flex items-center gap-2">
				<iconify-icon
					icon="mdi:state-machine"
					class="text-tertiary-500 dark:text-primary-500 text-xl"
				></iconify-icon>
				<h3 class="text-sm font-bold uppercase tracking-wider opacity-50">Workflow Status</h3>
			</div>
			{#if currentState}
				<span
					class="inline-flex items-center gap-2 px-3 py-1 font-bold text-xs rounded-full"
					style="background-color: {currentState.color}20; color: {currentState.color}; border: 1px solid {currentState.color}40;"
				>
					<Badge
						variant="surface"
						class="flex items-center gap-2 font-bold text-xs bg-transparent!"
					>
						<div class="h-2 w-2 rounded-full" style="background-color: {currentState.color}"></div>
						{currentState.label}
					</Badge>
				</span>
			{/if}
		</div>

		{#if !instance}
			<div
				class="p-4 rounded bg-surface-500/10 dark:bg-surface-500/10 text-center border-2 border-dashed border-(--admin-border-default)"
			>
				<p class="text-xs italic opacity-40 mb-2">No active workflow instance for this entry.</p>
				<Button
					variant="tertiary"
					onclick={() => triggerTransition(workflow?.states.find((s) => s.isInitial)?.id || '')}
					size="sm"
				>
					Start Workflow
				</Button>
			</div>
		{:else}
			<div class="space-y-3">
				<div class="flex flex-wrap gap-2">
					{#each availableTransitions as trans (trans.id)}
						<Button
							variant="primary"
							onclick={() => {
								selectedTargetStateId = trans.to;
								showComment = true;
							}}
							aria-label={trans.label}
							size="sm"
							class="text-xs"
						>
							{trans.label} ➔
						</Button>
					{/each}

					{#if availableTransitions.length === 0}
						<p class="text-xs italic opacity-40">
							This entry has reached a final state or no transitions are available.
						</p>
					{/if}
				</div>

				{#if showComment}
					<div class="space-y-3 pt-3 border-t border-(--admin-border-default)" transition:slide>
						<Textarea
							bind:value={comment}
							label="Workflow note"
							placeholder="Add a comment (optional)..."
							class="text-xs bg-surface-500/10 dark:bg-surface-500/10 border-none rounded focus:ring-primary-500"
							rows={2}
						></Textarea>
						<div class="flex justify-end gap-2">
							<Button
								variant="ghost"
								onclick={() => (showComment = false)}
								size="sm"
								class="text-[10px]">Cancel</Button
							>
							<Button
								variant="tertiary"
								onclick={() => triggerTransition(selectedTargetStateId)}
								size="sm"
								class="text-[10px]">Confirm Move</Button
							>
						</div>
					</div>
				{/if}
			</div>

			<!-- History Summary -->
			{#if instance && instance.history.length > 0}
				<div class="pt-2 border-t border-(--admin-border-default)">
					<p class="text-[10px] font-bold opacity-30 uppercase mb-2">Recent History</p>
					<div class="space-y-2">
						{#if instance && instance.history}
							{#each instance.history.slice(-3).reverse() as log, i (i)}
								<div class="text-[10px] flex items-center justify-between opacity-60">
									<span
										>{workflow.states.find((s) => s.id === log.fromState)?.label} ➔ {workflow.states.find(
											(s) => s.id === log.toState
										)?.label}</span
									>
									<span>{formatDate(log.timestamp)}</span>
								</div>
							{/each}
						{/if}
					</div>
				</div>
			{/if}
		{/if}
	</AdminCard>
{/if}
