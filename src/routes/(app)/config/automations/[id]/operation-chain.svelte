<!--
@file src/routes/(app)/config/automations/[id]/operation-chain.svelte
@description Step 2 of the automation editor: the operation chain builder.
Lazy-loaded from the editor route so `@thisux/sveltednd` and the operation
config forms never enter the initial chunk.

@component
**OperationChain**

### Props
- `operations` (bindable): The parent flow's operation array. In-place edits and
  drag/drop reordering both write through this binding.
- `activeStep`: Current editor step (the child only mounts on step 2; kept so the
  drag affordances preserve their original conditions).
- `availableTokens`: Token menu entries rendered by the inline token buttons.
- `onAdd` / `onRemove` / `onMove`: Parent-owned chain mutations.
- `onInsertToken`: Parent-owned token insertion into an operation config.

### Features
- Operation list with pointer drag/drop and keyboard reordering
- Type-specific config forms (webhook, email, log, set_field, condition)
- Token insertion dropdowns for token-aware fields
-->

<script lang="ts">
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import type {
		AutomationOperation,
		ConditionOperationConfig,
		EmailOperationConfig,
		LogOperationConfig,
		OperationType,
		SetFieldOperationConfig,
		WebhookOperationConfig
	} from '@src/services/background/automation/types';
	import { OPERATION_TYPES } from '@src/services/background/automation/types';
	import { untrack } from 'svelte';
	import { fade, slide } from 'svelte/transition';
	import { attachDraggable, attachDroppable } from '@thisux/sveltednd';
	import type { DragDropState } from '@thisux/sveltednd';
	import {
		automation_add_op_aria,
		automation_add_operation,
		automation_add_operation_hint,
		automation_body_token_aria,
		automation_chain_aria,
		automation_chain_hint_part1,
		automation_chain_hint_part2,
		automation_condition_field_aria,
		automation_condition_field_placeholder,
		automation_condition_value_aria,
		automation_condition_value_placeholder,
		automation_email_recipient_aria,
		automation_email_subject_aria,
		automation_field_placeholder,
		automation_http_method_placeholder,
		automation_log_level_placeholder,
		automation_log_message_aria,
		automation_move_down,
		automation_move_down_aria,
		automation_move_up,
		automation_move_up_aria,
		automation_operation_chain,
		automation_operations_empty_body,
		automation_operations_empty_title,
		automation_operator_placeholder,
		automation_remove_op_aria,
		automation_set_field_name_aria,
		automation_set_field_value_aria,
		automation_token_body_aria,
		automation_token_email_body_aria,
		automation_token_insert_aria,
		automation_token_message_aria,
		automation_token_recipient_aria,
		automation_token_subject_aria,
		automation_value_placeholder,
		automation_value_token_aria,
		automation_webhook_secret_aria,
		automation_webhook_secret_placeholder,
		automation_webhook_url_aria,
		automation_webhook_url_placeholder,
		builder_remove,
		common_insert_token
	} from '@src/paraglide/messages';

	interface TokenOption {
		label: string;
		value: string;
	}

	interface Props {
		operations: AutomationOperation[];
		activeStep: number;
		availableTokens: TokenOption[];
		onAdd: (type: OperationType) => void;
		onRemove: (index: number) => void;
		onMove: (index: number, direction: -1 | 1) => void;
		onInsertToken: (opIndex: number, field: string, token: string) => void;
	}

	let {
		operations = $bindable(),
		activeStep,
		availableTokens,
		onAdd,
		onRemove,
		onMove,
		onInsertToken
	}: Props = $props();

	const httpMethodOptions = [
		{ value: 'POST', label: 'POST' },
		{ value: 'PUT', label: 'PUT' },
		{ value: 'PATCH', label: 'PATCH' }
	];

	const logLevelOptions = [
		{ value: 'info', label: 'Info' },
		{ value: 'warn', label: 'Warning' },
		{ value: 'error', label: 'Error' }
	];

	const conditionOperatorOptions = [
		{ value: 'equals', label: 'Equals' },
		{ value: 'not_equals', label: 'Not Equals' },
		{ value: 'contains', label: 'Contains' },
		{ value: 'not_contains', label: 'Not Contains' },
		{ value: 'exists', label: 'Exists' },
		{ value: 'not_exists', label: 'Not Exists' }
	];

	function handleOperationDrop(state: DragDropState<AutomationOperation>) {
		const dragged = state.draggedItem;
		if (!dragged) return;

		const fromIndex = operations.indexOf(dragged);
		if (fromIndex < 0) return;
		const targetEl = state.targetElement?.closest('[data-op-id]') as HTMLElement | null;
		const targetOpId = targetEl?.dataset?.opId;

		let targetIndex: number;
		if (targetOpId) {
			targetIndex = operations.findIndex((o) => o.id === targetOpId);
			if (state.dropPosition === 'after') targetIndex++;
		} else {
			targetIndex = operations.length;
		}
		targetIndex = Math.max(0, Math.min(targetIndex, operations.length));

		if (fromIndex === targetIndex) return;
		operations = untrack(() => {
			const newOps = [...operations];
			newOps.splice(fromIndex, 1);
			const adjusted = fromIndex < targetIndex ? targetIndex - 1 : targetIndex;
			newOps.splice(adjusted, 0, dragged);
			return newOps;
		});
	}

	function getOperationMeta(type: OperationType) {
		return OPERATION_TYPES.find((t) => t.type === type);
	}
</script>

<div class="p-6 space-y-6" transition:fade>
	<div class="flex items-center justify-between">
		<h3 class="h3 font-bold flex items-center gap-2">
			<iconify-icon
				icon="mdi:cog-outline"
				class="text-tertiary-500 dark:text-primary-500"
			></iconify-icon>
			{automation_operation_chain()}
		</h3>
	</div>
	<p class="text-sm opacity-60">
		{automation_chain_hint_part1()}{' '}<code
			class="px-1 py-0.5 bg-surface-200 dark:bg-surface-700 rounded text-xs"
		>
			{'{{ tokens }}'}
		</code>{' '}{automation_chain_hint_part2()}
	</p>

	<!-- Operation List -->
	{#if operations.length > 0}
		<div
			class="space-y-3"
			{@attach attachDroppable(() => ({
				container: 'operations',
				callbacks: {
					onDrop: (s) => handleOperationDrop(s as DragDropState<AutomationOperation>)
				},
				direction: 'vertical' as const,
				attributes: { dragOverClass: 'bg-secondary-200' }
			}))}
			role="list"
			aria-label={automation_chain_aria()}
		>
			{#each operations as op, i (op.id)}
				{const meta = $derived(getOperationMeta(op.type))}
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<div
					class="card p-4 border border-surface-500/30 dark:border-surface-600 rounded bg-surface-500/10 dark:bg-surface-900 relative"
					transition:slide
					{@attach attachDraggable(() => ({
						container: 'operations',
						dragData: op,
						disabled: activeStep !== 2,
						keyboard: true
					}))}
					role="listitem"
					tabindex={activeStep === 2 ? 0 : -1}
				>
					<!-- Drag Handle -->
					<div
						class="absolute inset-s-1 top-1/2 -translate-y-1/2 opacity-20 hover:opacity-100 cursor-grab active:cursor-grabbing"
					>
						<iconify-icon icon="mdi:drag-vertical" class="text-xl"></iconify-icon>
					</div>

					<!-- Operation Header -->
					<div class="flex items-center justify-between mb-3 ms-4">
						<div class="flex items-center gap-2">
							<Badge preset="tonal" color="primary" size="sm">{i + 1}</Badge>
							<iconify-icon icon={meta?.icon || 'mdi:cog'} class="text-lg"></iconify-icon>
							<span class="font-bold">{meta?.label || op.type}</span>
						</div>
						<div class="flex items-center gap-1">
							<Button
								variant="ghost"
								onclick={() => onMove(i, -1)}
								disabled={i === 0}
								title={automation_move_up()}
								aria-label={automation_move_up_aria()}
								size="sm"
							>
								<iconify-icon icon="mdi:chevron-up"></iconify-icon>
							</Button>
							<Button
								variant="ghost"
								onclick={() => onMove(i, 1)}
								disabled={i === operations.length - 1}
								title={automation_move_down()}
								aria-label={automation_move_down_aria()}
								size="sm"
							>
								<iconify-icon icon="mdi:chevron-down"></iconify-icon>
							</Button>
							<Button
								variant="error"
								onclick={() => onRemove(i)}
								title={builder_remove()}
								aria-label={automation_remove_op_aria()}
								size="sm"
							>
								<iconify-icon icon="mdi:close"></iconify-icon>
							</Button>
						</div>
					</div>

					<!-- Webhook Config -->
					{#if op.type === 'webhook'}
						{const cfg = $derived(op.config as WebhookOperationConfig)}
						<div class="space-y-3">
							<div class="grid grid-cols-1 md:grid-cols-3 gap-3">
								<div class="md:col-span-2">
									<Input
										type="url"
										bind:value={cfg.url}
										label="Payload URL"
										placeholder={automation_webhook_url_placeholder()}
										aria-label={automation_webhook_url_aria()}
									/>
								</div>
								<Select
									bind:value={cfg.method}
									label="HTTP Method"
									options={httpMethodOptions}
									placeholder={automation_http_method_placeholder()}
								/>
							</div>
							<div class="relative">
								<Textarea
									label="Body Template (supports tokens)"
									textareaClass="font-mono text-xs pe-10"
									rows={3}
									placeholder={'{{ JSON.stringify(entry) }}'}
									bind:value={cfg.body}
								/>
								<div class="absolute inset-e-2 bottom-2 flex gap-1">
									<div class="dropdown">
										<Button
											variant="outline"
											type="button"
											title={common_insert_token()}
											aria-label={automation_token_body_aria()}
											size="sm"
											class="p-1 opacity-40 hover:opacity-100"
										>
											<iconify-icon icon="mdi:code-braces"></iconify-icon>
										</Button>
										<div
											class="dropdown-content rounded border border-(--admin-border-default) p-2 shadow-xl bg-surface-200 dark:bg-surface-700 z-50 text-[10px] min-w-37.5 text-(--admin-text-body)"
										>
											{#each availableTokens as token (token.value)}
												<Button
													variant="ghost"
													size="sm"
													class="block w-full text-start p-1 hover:bg-tertiary-500 dark:hover:bg-primary-500 hover:text-white dark:hover:text-surface-950 rounded"
													onclick={() => onInsertToken(i, 'body', token.value)}
												>
													{token.label}
												</Button>
											{/each}
										</div>
									</div>
								</div>
							</div>
							{#if cfg.url?.startsWith('https')}
								<div transition:slide>
									<Input
										type="password"
										autocomplete="new-password"
										bind:value={cfg.secret}
										label="Secret (HMAC-SHA256)"
										placeholder={automation_webhook_secret_placeholder()}
										inputClass="font-mono text-xs"
										aria-label={automation_webhook_secret_aria()}
									/>
								</div>
							{/if}
						</div>
					{/if}

					<!-- Email Config -->
					{#if op.type === 'email'}
						{const cfg = $derived(op.config as EmailOperationConfig)}
						<div class="space-y-3">
							<div class="relative">
								<Input
									bind:value={cfg.to}
									label="To (supports tokens)"
									placeholder={'editor@example.com or {{ entry.author_email }}'}
									inputClass="pe-10"
									aria-label={automation_email_recipient_aria()}
								/>
								<div class="absolute inset-e-2 bottom-1.5 flex gap-1">
									<div class="dropdown">
										<Button
											variant="outline"
											type="button"
											title={common_insert_token()}
											aria-label={automation_token_recipient_aria()}
											size="sm"
											class="p-1 opacity-40 hover:opacity-100"
										>
											<iconify-icon icon="mdi:code-braces"></iconify-icon>
										</Button>
										<div
											class="dropdown-content rounded border border-(--admin-border-default) p-2 shadow-xl bg-surface-200 dark:bg-surface-700 z-50 text-[10px] min-w-37.5 text-(--admin-text-body)"
										>
											{#each availableTokens as token (token.value)}
												<Button
													variant="ghost"
													size="sm"
													class="block w-full text-start p-1 hover:bg-tertiary-500 dark:hover:bg-primary-500 hover:text-white dark:hover:text-surface-950 rounded"
													onclick={() => onInsertToken(i, 'to', token.value)}
												>
													{token.label}
												</Button>
											{/each}
										</div>
									</div>
								</div>
							</div>
							<div class="relative">
								<Input
									bind:value={cfg.subject}
									label="Subject (supports tokens)"
									placeholder={'New article published: {{ entry.title }}'}
									inputClass="pe-10"
									aria-label={automation_email_subject_aria()}
								/>
								<div class="absolute inset-e-2 bottom-1.5 flex gap-1">
									<div class="dropdown">
										<Button
											variant="outline"
											type="button"
											title={common_insert_token()}
											aria-label={automation_token_subject_aria()}
											size="sm"
											class="p-1 opacity-40 hover:opacity-100"
										>
											<iconify-icon icon="mdi:code-braces"></iconify-icon>
										</Button>
										<div
											class="dropdown-content rounded border border-(--admin-border-default) p-2 shadow-xl bg-surface-200 dark:bg-surface-700 z-50 text-[10px] min-w-37.5 text-(--admin-text-body)"
										>
											{#each availableTokens as token (token.value)}
												<Button
													variant="ghost"
													size="sm"
													class="block w-full text-start p-1 hover:bg-tertiary-500 dark:hover:bg-primary-500 hover:text-white dark:hover:text-surface-950 rounded"
													onclick={() => onInsertToken(i, 'subject', token.value)}
													aria-label={automation_token_insert_aria({
														token: token.label
													})}
												>
													{token.label}
												</Button>
											{/each}
										</div>
									</div>
								</div>
							</div>
							<div class="relative">
								<Textarea
									label="Body (HTML) (supports tokens)"
									textareaClass="text-xs pe-10"
									rows={4}
									placeholder={
										'<p>Entry <strong>{{ entry.title }}</strong> was {{ trigger.event }}.</p>'
									}
									bind:value={cfg.body}
								/>
								<div class="absolute inset-e-2 bottom-2 flex gap-1">
									<div class="dropdown">
										<Button
											variant="outline"
											type="button"
											title={common_insert_token()}
											aria-label={automation_token_email_body_aria()}
											size="sm"
											class="p-1 opacity-40 hover:opacity-100"
										>
											<iconify-icon icon="mdi:code-braces"></iconify-icon>
										</Button>
										<div
											class="dropdown-content rounded border border-(--admin-border-default) p-2 shadow-xl bg-surface-200 dark:bg-surface-700 z-50 text-[10px] min-w-37.5 text-(--admin-text-body)"
										>
											{#each availableTokens as token (token.value)}
												<Button
													variant="ghost"
													size="sm"
													class="block w-full text-start p-1 hover:bg-tertiary-500 dark:hover:bg-primary-500 hover:text-white dark:hover:text-surface-950 rounded"
													onclick={() => onInsertToken(i, 'body', token.value)}
													aria-label={automation_body_token_aria({
														token: token.label
													})}
												>
													{token.label}
												</Button>
											{/each}
										</div>
									</div>
								</div>
							</div>
						</div>
					{/if}

					<!-- Log Config -->
					{#if op.type === 'log'}
						{const cfg = $derived(op.config as LogOperationConfig)}
						<div class="space-y-3">
							<div class="grid grid-cols-1 md:grid-cols-3 gap-3">
								<div class="relative md:col-span-2">
									<Input
										bind:value={cfg.message}
										label="Message (supports tokens)"
										placeholder={'{{ trigger.event }}: {{ entry.title }}'}
										inputClass="pe-10"
										aria-label={automation_log_message_aria()}
									/>
									<div class="absolute inset-e-2 bottom-1.5 flex gap-1">
										<div class="dropdown">
											<Button
												variant="outline"
												type="button"
												title={common_insert_token()}
												aria-label={automation_token_message_aria()}
												size="sm"
												class="p-1 opacity-40 hover:opacity-100"
											>
												<iconify-icon icon="mdi:code-braces"></iconify-icon>
											</Button>
											<div
												class="dropdown-content rounded border border-(--admin-border-default) p-2 shadow-xl bg-surface-200 dark:bg-surface-700 z-50 text-[10px] min-w-37.5 text-(--admin-text-body)"
											>
												{#each availableTokens as token (token.value)}
													<Button
														variant="ghost"
														size="sm"
														class="block w-full text-start p-1 hover:bg-tertiary-500 dark:hover:bg-primary-500 hover:text-white dark:hover:text-surface-950 rounded"
														onclick={() => onInsertToken(i, 'message', token.value)}
													>
														{token.label}
													</Button>
												{/each}
											</div>
										</div>
									</div>
								</div>
								<Select
									bind:value={cfg.level}
									label="Log Level"
									options={logLevelOptions}
									placeholder={automation_log_level_placeholder()}
								/>
							</div>
						</div>
					{/if}

					<!-- Set Field Config -->
					{#if op.type === 'set_field'}
						{const cfg = $derived(op.config as SetFieldOperationConfig)}
						<div class="grid grid-cols-2 gap-3">
							<Input
								bind:value={cfg.field}
								label="Field Name"
								placeholder={automation_field_placeholder()}
								aria-label={automation_set_field_name_aria()}
							/>
							<div class="relative">
								<Input
									bind:value={cfg.value}
									label="Value (supports tokens)"
									placeholder={automation_value_placeholder()}
									inputClass="pe-10"
									aria-label={automation_set_field_value_aria()}
								/>
								<div class="absolute inset-e-2 bottom-1.5 flex gap-1">
									<div class="dropdown">
										<Button
											variant="outline"
											type="button"
											title={common_insert_token()}
											size="sm"
											class="p-1 opacity-40 hover:opacity-100"
										>
											<iconify-icon icon="mdi:code-braces"></iconify-icon>
										</Button>
										<div
											class="dropdown-content rounded border border-(--admin-border-default) p-2 shadow-xl bg-surface-200 dark:bg-surface-700 z-50 text-[10px] min-w-37.5 text-(--admin-text-body)"
										>
											{#each availableTokens as token (token.value)}
												<Button
													variant="ghost"
													size="sm"
													class="block w-full text-start p-1 hover:bg-tertiary-500 dark:hover:bg-primary-500 hover:text-white dark:hover:text-surface-950 rounded"
													onclick={() => onInsertToken(i, 'value', token.value)}
													aria-label={automation_value_token_aria({
														token: token.label
													})}
												>
													{token.label}
												</Button>
											{/each}
										</div>
									</div>
								</div>
							</div>
						</div>
					{/if}

					<!-- Condition Config -->
					{#if op.type === 'condition'}
						{const cfg = $derived(op.config as ConditionOperationConfig)}
						<div class="grid grid-cols-3 gap-3">
							<Input
								bind:value={cfg.field}
								label="Field"
								placeholder={automation_condition_field_placeholder()}
								aria-label={automation_condition_field_aria()}
							/>
							<Select
								bind:value={cfg.operator}
								label="Operator"
								options={conditionOperatorOptions}
								placeholder={automation_operator_placeholder()}
							/>
							<Input
								bind:value={cfg.value}
								label="Value"
								placeholder={automation_condition_value_placeholder()}
								aria-label={automation_condition_value_aria()}
							/>
						</div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}

	{#if operations.length === 0}
		<div
			class="rounded border border-dashed border-surface-500/40 p-6 text-center"
			data-testid="automation-operations-empty"
		>
			<iconify-icon
				icon="mdi:playlist-plus"
				width="32"
				class="mb-2 text-(--admin-text-muted)"
			></iconify-icon>
			<p class="font-medium">{automation_operations_empty_title()}</p>
			<p class="mt-1 text-xs text-(--admin-text-muted)">
				{automation_operations_empty_body()}
			</p>
		</div>
	{/if}

	<!-- Add Operation Buttons -->
	<div
		class="border-2 border-dashed border-surface-500/30 dark:border-surface-600 rounded p-4"
		data-testid="automation-add-ops"
	>
		<p class="text-sm font-medium opacity-70">{automation_add_operation()}</p>
		<p class="mb-3 text-xs text-(--admin-text-muted)">
			{automation_add_operation_hint()}
		</p>
		<div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2">
			{#each OPERATION_TYPES as opType (opType.type)}
				<Button
					variant="surface"
					class="h-auto p-3 text-center border border-surface-500/30 hover:border-tertiary-500 dark:border-primary-500 transition-all duration-200 rounded hover:scale-105"
					onclick={() => onAdd(opType.type)}
					aria-label={automation_add_op_aria({ operation: opType.label })}
					data-testid={`automation-add-op-${opType.type}`}
				>
					<iconify-icon icon={opType.icon} class="text-xl mb-1"></iconify-icon>
					<p class="text-xs font-medium">{opType.label}</p>
					<p class="mt-0.5 text-[10px] leading-tight opacity-60">
						{opType.description}
					</p>
				</Button>
			{/each}
		</div>
	</div>
</div>

<style>
	.dropdown {
		position: relative;
		display: inline-block;
	}
	.dropdown-content {
		display: none;
		position: absolute;
		right: 0;
		bottom: 100%;
		min-width: 160px;
		z-index: 50;
	}
	.dropdown:hover .dropdown-content {
		display: block;
	}
</style>
