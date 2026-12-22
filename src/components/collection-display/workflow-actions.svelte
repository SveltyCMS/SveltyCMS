<!--
@file src/components/collection-display/workflow-actions.svelte
@component Workflow Transition Controls for Content Entries
 -->
<script lang="ts">
	import { logger } from '@utils/logger';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { collections } from '@src/stores/collection-store.svelte';
	import { clientJsonHeaders } from '@utils/security/client-csrf';
	import { createAsyncResource } from '@utils/async-resource.svelte';
	import { slide } from 'svelte/transition';
	import { page } from '$app/state';
	import type {
		WorkflowDefinition,
		WorkflowInstance,
		WorkflowTransitionOption
	} from '@src/types/workflow-types';
	import Button from '@components/ui/button.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import { formatDate } from '@utils/format-date';

	interface Props {
		collectionId: string;
		entryId: string;
	}

	type WorkflowInstanceWithActors = WorkflowInstance & {
		actorNames?: Record<string, string>;
	};

	const { collectionId, entryId }: Props = $props();

	let instanceOverride = $state<WorkflowInstanceWithActors | null>(null);
	let transitioning = $state(false);
	let claiming = $state(false);
	let comment = $state('');
	let commentError = $state('');
	let selectedTargetStateId = $state('');
	let showAllHistory = $state(false);

	const currentUserId = $derived(
		String((page.data as { user?: { _id?: unknown } })?.user?._id ?? '')
	);

	const workflowResource = createAsyncResource(
		() => (collectionId && entryId ? { collectionId, entryId } : null),
		async ({ collectionId: cid, entryId: eid }, signal) => {
			instanceOverride = null;
			const [wfRes, instRes] = await Promise.all([
				fetch(`/api/workflows?collectionId=${encodeURIComponent(cid)}`, { signal }),
				fetch(
					`/api/workflows?entryId=${encodeURIComponent(eid)}&collectionId=${encodeURIComponent(cid)}`,
					{ signal }
				)
			]);
			const [wfData, instData] = await Promise.all([wfRes.json(), instRes.json()]);
			return {
				workflow: wfData.success ? (wfData.data as WorkflowDefinition) : null,
				instance: instData.success ? (instData.data as WorkflowInstanceWithActors) : null
			};
		},
		{
			onError: (err) => logger.error('Failed to load workflow data:', err)
		}
	);

	const workflow = $derived(workflowResource.data?.workflow ?? null);
	const instance = $derived(instanceOverride ?? workflowResource.data?.instance ?? null);
	// Only the FIRST load hides the panel; a running transition keeps it mounted
	// (it used to vanish and reappear because `transitioning` counted as loading).
	const loading = $derived(workflowResource.loading);
	const busy = $derived(loading || transitioning || claiming);

	const currentState = $derived.by(() => {
		const currentInstance = instance;
		if (!currentInstance || !workflow) return null;
		return workflow.states.find((s) => s.id === currentInstance.currentState) || null;
	});

	/**
	 * Server-computed options carry `allowed` + `reason`; the fallback keeps an
	 * older payload usable (plain definition transitions, no verdict).
	 */
	const availableTransitions = $derived.by<WorkflowTransitionOption[]>(() => {
		const currentInstance = instance;
		if (!currentInstance || !workflow) return [];
		if (
			Array.isArray(currentInstance.allowedTransitions) &&
			currentInstance.allowedTransitions.length
		) {
			return currentInstance.allowedTransitions;
		}
		return workflow.transitions
			.filter((t) => t.from === currentInstance.currentState)
			.map((t) => ({
				id: t.id,
				from: t.from,
				to: t.to,
				label: t.label,
				requiredRole: t.requiredRole,
				requiresComment: t.requireComment === true,
				allowed: true
			}));
	});

	const selectedOption = $derived(
		availableTransitions.find((t) => t.to === selectedTargetStateId) ?? null
	);
	const selectedNeedsComment = $derived(Boolean(selectedOption?.requiresComment));
	const initialState = $derived(workflow?.states.find((s) => s.isInitial) ?? null);
	const needsClaim = $derived(
		Boolean(currentState?.requiresAssignee && instance && !instance.assigneeId)
	);
	const history = $derived(instance?.history ?? []);
	const visibleHistory = $derived(showAllHistory ? history : history.slice(-3));
	const canClaim = $derived(needsClaim && Boolean(currentUserId));

	async function triggerTransition(targetStateId: string) {
		if (!targetStateId) return;
		if (selectedNeedsComment && !comment.trim()) {
			commentError = 'This step needs a reason (it sends the entry back).';
			return;
		}
		commentError = '';
		transitioning = true;
		try {
			const res = await fetch('/api/workflows', {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({
					entryId,
					collectionId,
					targetStateId,
					comment: comment.trim() || undefined
				})
			});

			const data = await res.json();
			if (data.success && data.data) {
				const next = data.data as WorkflowInstanceWithActors;
				instanceOverride = {
					...next,
					actorNames: {
						...instance?.actorNames,
						...next.actorNames
					}
				};
				// Sync the active entry's status immediately when a workflow transition
				// lands on a final state so the right-side Status panel reflects PUBLISHED
				// without requiring a manual page reload.
				const landedState = workflow?.states.find((s) => s.id === next.currentState);
				if (
					landedState?.isFinal &&
					workflow?.gatePublication !== false &&
					collections.activeValue &&
					String(collections.activeValue._id) === String(entryId)
				) {
					collections.activeValue = {
						...collections.activeValue,
						status: 'publish'
					};
				}
				toast.success('State transitioned successfully');
				selectedTargetStateId = '';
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

	async function claimStep() {
		if (!currentUserId) {
			toast.error('Sign in again to claim this review step');
			return;
		}
		claiming = true;
		try {
			const res = await fetch('/api/workflows', {
				method: 'PATCH',
				headers: clientJsonHeaders(),
				body: JSON.stringify({ entryId, assigneeId: currentUserId })
			});
			const data = await res.json();
			if (data.success && data.data) {
				// Keep the per-actor verdict: the claim does not re-query the server.
				const next = data.data as WorkflowInstanceWithActors;
				instanceOverride = {
					...next,
					actorNames: {
						...instance?.actorNames,
						...next.actorNames
					},
					// Only the assignment lock is lifted by claiming — a role or base
					// permission rejection stays exactly as the server reported it.
					allowedTransitions: availableTransitions.map((option) =>
						option.reason?.includes('assigned to another reviewer') ||
						option.reason?.includes('has to be claimed')
							? { ...option, allowed: true, reason: undefined }
							: option
					)
				};
				toast.success('Review step claimed');
			} else {
				toast.error(data.message || 'Could not claim this step');
			}
		} catch (err) {
			logger.debug('Workflow claim error:', err);
			toast.error('Network error while claiming the step');
		} finally {
			claiming = false;
		}
	}

	function formatActor(id: string | undefined): string {
		if (!id) return '';
		if (id === currentUserId) return 'you';
		return instance?.actorNames?.[id]?.trim() || id.slice(0, 8);
	}
</script>

{#if !loading && workflow}
	<AdminCard
		class="p-4 border border-(--admin-border-default) shadow-sm space-y-4"
		data-testid="workflow-panel"
	>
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
					class="inline-flex items-center gap-2 px-3 py-1 font-bold text-xs rounded-full text-surface-900 dark:text-surface-50"
					style="background-color: {currentState.color}20; border: 1px solid {currentState.color}50;"
				>
					<Badge
						variant="surface"
						class="flex items-center gap-2 font-bold text-xs bg-transparent! text-surface-900 dark:text-surface-50"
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
				<p class="text-xs italic opacity-40 mb-2">
					This entry is not enrolled in the workflow yet.
				</p>
				<Button
					variant="tertiary"
					onclick={() => triggerTransition(initialState?.id || '')}
					size="sm"
					disabled={busy || !initialState}
					data-testid="workflow-start"
				>
					{transitioning
						? 'Starting…'
						: `Start Workflow (${initialState?.label ?? 'initial state'})`}
				</Button>
			</div>
		{:else}
			<div class="space-y-3">
				{#if instance.assigneeId}
					<p class="text-[11px] opacity-60">
						Assigned reviewer:
						<span class="font-semibold">
							{formatActor(instance.assigneeId)}
						</span>
					</p>
				{/if}

				{#if needsClaim}
					<div
						class="rounded border border-warning-500/40 bg-warning-500/10 p-3 text-xs flex items-center justify-between gap-3"
					>
						<span>This review step is unassigned. Claim it before you approve or reject.</span>
						<Button
							variant="secondary"
							size="sm"
							class="text-xs"
							disabled={busy || !canClaim}
							onclick={claimStep}
							data-testid="workflow-claim"
						>
							{claiming ? 'Claiming…' : 'Claim for review'}
						</Button>
					</div>
				{/if}

				<div class="flex flex-wrap gap-2">
					{#each availableTransitions.filter((t) => t.allowed) as trans (trans.id)}
						<Button
							variant={trans.allowed ? 'primary' : 'ghost'}
							onclick={() => {
								if (!trans.allowed) {
									toast.error(trans.reason || 'You cannot run this step');
									return;
								}
								selectedTargetStateId = trans.to;
								commentError = '';
							}}
							aria-label={trans.allowed ? trans.label : `${trans.label} (locked)`}
							title={trans.allowed ? trans.label : (trans.reason ?? 'Not allowed')}
							disabled={busy || !trans.allowed}
							size="sm"
							class="text-xs"
							data-testid={`workflow-transition-${trans.to}`}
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

				{#if availableTransitions.some((trans) => !trans.allowed && trans.reason)}
					<ul class="space-y-1 text-[11px] opacity-60">
						{#each
							availableTransitions.filter(
								(trans) => !trans.allowed && trans.reason
							) as locked (locked.id)
						}
							<li>
								<span class="font-semibold">{locked.label}:</span>
								{locked.reason}
							</li>
						{/each}
					</ul>
				{/if}

				{#if selectedTargetStateId}
					<div class="space-y-3 pt-3 border-t border-(--admin-border-default)" transition:slide>
						<Textarea
							bind:value={comment}
							label={selectedNeedsComment ? 'Reason (required)' : 'Workflow note (optional)'}
							placeholder={
								selectedNeedsComment
									? 'Explain why this entry goes back…'
									: 'Add a comment (optional)...'
							}
							required={selectedNeedsComment}
							error={commentError}
							class="text-xs bg-surface-500/10 dark:bg-surface-500/10 border-none rounded focus:ring-primary-500"
							rows={2}
						></Textarea>
						<div class="flex justify-end gap-2">
							<Button
								variant="ghost"
								onclick={() => {
									selectedTargetStateId = '';
									commentError = '';
								}}
								size="sm"
								class="text-[10px]"
								disabled={transitioning}
							>
								Cancel
							</Button>
							<Button
								variant="primary"
								onclick={() => triggerTransition(selectedTargetStateId)}
								size="sm"
								class="text-[10px]"
								disabled={busy || (selectedNeedsComment && !comment.trim())}
								data-testid="workflow-transition-confirm"
							>
								{transitioning ? 'Moving…' : 'Confirm Move'}
							</Button>
						</div>
					</div>
				{/if}
			</div>

			<!-- History: full trail on demand (each row carries actor + comment) -->
			{#if history.length > 0}
				<div class="pt-2 border-t border-(--admin-border-default)">
					<div class="flex items-center justify-between mb-2">
						<p class="text-[10px] font-bold opacity-30 uppercase">
							{showAllHistory ? 'History' : 'Recent History'}
						</p>
						{#if history.length > 3}
							<button
								type="button"
								class="text-[10px] underline opacity-50 hover:opacity-80"
								onclick={() => (showAllHistory = !showAllHistory)}
							>
								{showAllHistory ? 'Show less' : `Show all (${history.length})`}
							</button>
						{/if}
					</div>
					<div class="space-y-2">
						{#each visibleHistory.slice().reverse() as log, i (i)}
							<div class="text-[10px] space-y-0.5">
								<div class="flex items-center justify-between opacity-60">
									<span>
										{workflow.states.find((s) => s.id === log.fromState)?.label ?? log.fromState}
										➔
										{workflow.states.find((s) => s.id === log.toState)?.label ?? log.toState}
									</span>
									<span>
										{formatDate(log.timestamp)}
										{#if log.userId}
											· {formatActor(log.userId)}
										{/if}
									</span>
								</div>
								{#if log.comment}
									<p class="italic opacity-50 ps-2 border-s border-(--admin-border-default)">
										{log.comment}
									</p>
								{/if}
							</div>
						{/each}
					</div>
				</div>
			{/if}
		{/if}
	</AdminCard>
{/if}
