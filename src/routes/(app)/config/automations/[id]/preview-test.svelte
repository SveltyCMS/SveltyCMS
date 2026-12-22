<!--
@file src/routes/(app)/config/automations/[id]/preview-test.svelte
@description Step 3 of the automation editor: flow summary, test trigger, and
execution results. Lazy-loaded from the editor route so the result renderer and
token reference stay out of the initial chunk.

@component
**PreviewTest**

### Props
- `flow`: The parent-owned automation flow (read-only here).
- `isTesting`: Test request in flight.
- `testResult`: Last execution result, or `null`.
- `onTest`: Parent-owned test request (shared with the Ctrl/Cmd+Enter shortcut).
- `executionLogs`: Persisted run history (latest first), shown under the test panel.

### Features
- Flow summary (name, active state, trigger, operation chain)
- Test execution (including unsaved drafts) with per-operation result rendering
- Log Message output surfaced in the result and in the recent-run history
- Token reference panel
-->

<script module lang="ts">
	/** Shape of the `POST /api/automations/:id/test` result payload. */
	export interface AutomationTestResult {
		status: string;
		duration: number;
		operationResults: {
			type: string;
			status: string;
			duration: number;
			error?: string;
			/** Resolved message written by a Log Message operation. */
			output?: string;
		}[];
	}
</script>

<script lang="ts">
	import AdminCard from '@components/admin-card.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import type {
		AutomationFlow,
		ExecutionLogEntry,
		OperationType
	} from '@src/services/background/automation/types';
	import { AUTOMATION_EVENTS, OPERATION_TYPES } from '@src/services/background/automation/types';
	import { fade, slide } from 'svelte/transition';
	import { formatRelativeDate } from '@utils/date';
	import {
		automation_chain_label,
		automation_ctrl_enter,
		automation_manual,
		automation_no_operations,
		automation_paused,
		automation_preview_intro,
		automation_preview_test,
		automation_run_test,
		automation_run_test_aria,
		automation_show_details,
		automation_test_warning,
		automation_testing,
		automation_tokens_entry,
		automation_tokens_reference,
		automation_tokens_system,
		automation_tokens_trigger,
		automation_tokens_user,
		automation_trigger_label,
		common_active,
		global_search_section_recent
	} from '@src/paraglide/messages';

	interface Props {
		flow: AutomationFlow;
		isTesting: boolean;
		testResult: AutomationTestResult | null;
		onTest: () => void;
		/** Persisted run history for this flow (latest first), if any. */
		executionLogs?: ExecutionLogEntry[];
	}

	let { flow, isTesting, testResult, onTest, executionLogs = [] }: Props = $props();

	/** A draft can be tested without saving once it has a real trigger and chain. */
	const canTest = $derived(
		flow.operations.length > 0 &&
			(flow.trigger.type === 'event'
				? (flow.trigger.events?.length ?? 0) > 0
				: flow.trigger.type === 'schedule'
					? Boolean(flow.trigger.cron)
					: true)
	);

	function getOperationMeta(type: OperationType) {
		return OPERATION_TYPES.find((t) => t.type === type);
	}

	/** Log messages written by this run's operations, in chain order. */
	function runLogMessages(
		results: { type: string; status: string; output?: string }[] | undefined
	): string[] {
		if (!results) return [];
		return results
			.filter((r) => r.type === 'log' && typeof r.output === 'string' && r.output.trim() !== '')
			.map((r) => r.output as string);
	}
</script>

<div class="p-6 space-y-6" transition:fade>
	<h3 class="h3 font-bold flex items-center gap-2">
		<iconify-icon
			icon="mdi:eye-outline"
			class="text-tertiary-500 dark:text-primary-500"
		></iconify-icon>
		{automation_preview_test()}
	</h3>
	<p class="text-sm text-(--admin-text-muted)">{automation_preview_intro()}</p>

	<!-- Flow Summary -->
	<AdminCard class="border border-surface-500/20 bg-surface-500/10 p-4 rounded space-y-3">
		<div class="flex items-center justify-between">
			<h4 class="font-bold text-lg">{flow.name || 'Untitled'}</h4>
			{#if flow.active}
				<Badge variant="success" size="sm" class="uppercase">{common_active()}</Badge>
			{:else}
				<Badge preset="tonal" color="surface" size="sm" class="uppercase">
					{automation_paused()}
				</Badge>
			{/if}
		</div>

		{#if flow.description}
			<p class="text-sm opacity-70">{flow.description}</p>
		{/if}

		<!-- Trigger Info -->
		<div class="flex items-center gap-2 text-sm">
			<span class="font-medium">{automation_trigger_label()}</span>
			{#if flow.trigger.type === 'event'}
				{#each flow.trigger.events || [] as event (event)}
					{const meta = $derived(AUTOMATION_EVENTS.find((e) => e.event === event))}
					<Badge preset="tonal" color="primary" size="sm">
						<iconify-icon icon={meta?.icon || 'mdi:flash'} class="me-1"></iconify-icon>
						{meta?.label || event}
					</Badge>
				{/each}
			{:else if flow.trigger.type === 'schedule'}
				<Badge preset="tonal" color="warning" size="sm">
					<iconify-icon icon="mdi:clock-outline" class="me-1"></iconify-icon>
					{flow.trigger.cronLabel || flow.trigger.cron || 'Schedule'}
				</Badge>
			{:else}
				<Badge preset="tonal" color="surface" size="sm">{automation_manual()}</Badge>
			{/if}
		</div>

		<!-- Operations Chain -->
		<div class="flex flex-wrap items-center gap-2 text-sm">
			<span class="font-medium">{automation_chain_label()}</span>
			{#each flow.operations as op, i (op.id)}
				{const meta = $derived(getOperationMeta(op.type))}
				<Badge preset="tonal" color="secondary" size="sm">
					<iconify-icon icon={meta?.icon || 'mdi:cog'} class="me-1"></iconify-icon>
					{meta?.label || op.type}
				</Badge>
				{#if i < flow.operations.length - 1}
					<iconify-icon icon="mdi:arrow-right" class="text-xs opacity-40"></iconify-icon>
				{/if}
			{/each}
			{#if flow.operations.length === 0}
				<span class="text-xs opacity-50 italic">{automation_no_operations()}</span>
			{/if}
		</div>
	</AdminCard>

	<!-- Test Execution -->
	<div class="space-y-3">
		<div
			class="flex items-start gap-2 rounded border border-warning-500/30 bg-warning-500/10 p-3 text-xs text-warning-500"
			data-testid="automation-test-warning"
		>
			<iconify-icon icon="mdi:alert-outline" width="16" class="mt-0.5 shrink-0"></iconify-icon>
			<span>{automation_test_warning()}</span>
		</div>
		<div class="flex items-center gap-3">
			<Button
				variant="tertiary"
				onclick={onTest}
				disabled={isTesting || !canTest}
				aria-label={automation_run_test_aria()}
			>
				{#if isTesting}
					<iconify-icon icon="mdi:loading" class="animate-spin"></iconify-icon>
					<span>{automation_testing()}</span>
				{:else}
					<iconify-icon icon="mdi:play-outline"></iconify-icon>
					<span>{automation_run_test()}</span>
					<span class="text-[10px] opacity-60 ms-1 hidden sm:inline">
						{automation_ctrl_enter()}
					</span>
				{/if}
			</Button>
		</div>

		<!-- Test Results -->
		{#if testResult}
			<div
				class={[
					'card p-4 rounded border',
					testResult.status === 'success' && 'bg-success-500/10 border-success-500',
					testResult.status === 'failure' && 'bg-error-500/10 border-error-500',
					testResult.status === 'skipped' && 'bg-warning-500/10 border-warning-500'
				]}
				transition:slide
			>
				<div class="flex items-center gap-2 mb-3">
					<iconify-icon
						icon={
							testResult.status === 'success'
								? 'mdi:check-circle'
								: testResult.status === 'failure'
									? 'mdi:close-circle'
									: 'mdi:skip-next-circle'
						}
						class={[
							'text-xl',
							testResult.status === 'success' && 'text-success-600',
							testResult.status === 'failure' && 'text-error-600',
							testResult.status === 'skipped' && 'text-warning-600'
						]}
					></iconify-icon>
					<span class="font-bold uppercase text-sm">{testResult.status}</span>
					<span class="text-xs opacity-60">({testResult.duration}ms)</span>
				</div>

				{#each testResult.operationResults as opResult, i (i)}
					{const opMeta = $derived(OPERATION_TYPES.find((t) => t.type === opResult.type))}
					<div class="py-2 border-t border-(--admin-border-default)">
						<div class="flex items-center gap-2 text-sm mb-1">
							<iconify-icon
								icon={
									opResult.status === 'success'
										? 'mdi:check'
										: opResult.status === 'failure'
											? 'mdi:close'
											: 'mdi:skip-next'
								}
								class={[
									opResult.status === 'success' && 'text-success-600',
									opResult.status === 'failure' && 'text-error-600',
									opResult.status === 'skipped' && 'text-warning-600'
								]}
							></iconify-icon>
							<iconify-icon icon={opMeta?.icon || 'mdi:cog'} class="opacity-60"></iconify-icon>
							<span class="font-medium">{opMeta?.label || opResult.type}</span>
							<span class="text-xs opacity-50 ms-auto">{opResult.duration}ms</span>
						</div>
						{#if opResult.error}
							<div class="text-xs text-error-600 mb-1">{opResult.error}</div>
						{/if}
						{#if opResult.type === 'log' && opResult.output}
							<div
								class="text-xs text-(--admin-text-body) bg-surface-500/10 rounded p-2 mb-1 font-mono"
								data-testid="automation-log-output"
							>
								{opResult.output}
							</div>
						{/if}

						<details class="text-[10px] opacity-60">
							<summary class="cursor-pointer hover:opacity-100">
								{automation_show_details()}
							</summary>
							<pre class="bg-surface-900 text-surface-100 p-2 rounded mt-1 overflow-auto max-h-32">{
								JSON.stringify(opResult, null, 2)
							}</pre>
						</details>
					</div>
				{/each}
			</div>
		{/if}
	</div>

	<!-- Recent runs (persisted, tenant-scoped) -->
	{#if executionLogs.length > 0}
		<div class="space-y-2" data-testid="automation-recent-runs">
			<h4 class="text-sm font-semibold text-(--admin-text-body)">
				{global_search_section_recent()}
			</h4>
			{#each executionLogs.slice(0, 5) as run (run.id)}
				<div class="rounded border border-surface-500/20 bg-surface-500/10 p-3 text-xs">
					<div class="flex items-center gap-2 mb-1">
						<iconify-icon
							icon={
								run.status === 'success'
									? 'mdi:check-circle'
									: run.status === 'failure'
										? 'mdi:close-circle'
										: 'mdi:skip-next-circle'
							}
							class={
								run.status === 'success'
									? 'text-success-600'
									: run.status === 'failure'
										? 'text-error-600'
										: 'text-warning-600'
							}
						></iconify-icon>
						<span class="font-bold uppercase">{run.status}</span>
						<span class="opacity-50">{formatRelativeDate(run.timestamp)}</span>
						<span class="opacity-50 ms-auto">{run.duration}ms</span>
					</div>
					{#each runLogMessages(run.operationResults) as msg (msg)}
						<div class="font-mono text-(--admin-text-body) bg-surface-500/10 rounded p-1.5 mt-1">
							{msg}
						</div>
					{/each}
				</div>
			{/each}
		</div>
	{/if}

	<!-- Token Reference -->
	<details class="rounded border border-surface-500/20 bg-surface-500/10">
		<summary class="p-3 cursor-pointer font-medium text-sm flex items-center gap-2">
			<iconify-icon icon="mdi:code-braces"></iconify-icon>
			{automation_tokens_reference()}
		</summary>
		<div class="px-3 pb-3 grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
			<div>
				<p class="font-bold mb-1">{automation_tokens_entry()}</p>
				<code class="block opacity-70">{'{{ entry.title }}'}</code>
				<code class="block opacity-70">{'{{ entry.status }}'}</code>
				<code class="block opacity-70">{'{{ entry.author }}'}</code>
				<code class="block opacity-70">{'{{ entry.<field_name> }}'}</code>
			</div>
			<div>
				<p class="font-bold mb-1">{automation_tokens_trigger()}</p>
				<code class="block opacity-70">{'{{ trigger.event }}'}</code>
				<code class="block opacity-70">{'{{ trigger.collection }}'}</code>
				<code class="block opacity-70">{'{{ trigger.timestamp }}'}</code>
				<code class="block opacity-70">{'{{ trigger.previous.<field> }}'}</code>
			</div>
			<div>
				<p class="font-bold mb-1">{automation_tokens_user()}</p>
				<code class="block opacity-70">{'{{ user.email }}'}</code>
				<code class="block opacity-70">{'{{ user.username }}'}</code>
			</div>
			<div>
				<p class="font-bold mb-1">{automation_tokens_system()}</p>
				<code class="block opacity-70">{'{{ system.now }}'}</code>
			</div>
		</div>
	</details>
</div>
