<!--
@files src/routes/(app)/config/automations/[id]/+page.svelte
@component
**Automation Editor — 3-Step Stepper**
Full automation flow editor with trigger picker, operation chain builder,
and preview/test functionality. Reuses TokenPicker patterns.

### Features
- Step 1: Trigger configuration (event hooks, schedule, manual)
- Step 2: Operation chain builder (webhook, email, log, set_field, condition)
- Step 3: Preview & Test with live execution results
-->

<script lang="ts">
	import AdminCard from '@components/admin-card.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import Input from '@components/ui/input.svelte';
	import Loader from '@components/ui/loader.svelte';
	import { memoizeLazyLoader } from '@utils/lazy-module';
	import type {
		AgenticTaskOperationConfig,
		AutomationEvent,
		AutomationFlow,
		AutomationOperation,
		ConditionOperationConfig,
		EmailOperationConfig,
		LogOperationConfig,
		OperationType,
		SetFieldOperationConfig,
		WebhookOperationConfig
	} from '@src/services/background/automation/types';
	import { AUTOMATION_EVENTS } from '@src/services/background/automation/types';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { untrack } from 'svelte';
	import { fade, slide } from 'svelte/transition';
	import { generateUUID as uuidv4 } from '@utils/native-utils';
	import { navigateSafely } from '@utils/navigation';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import {
		automation_cancel_aria,
		automation_cron_aria,
		automation_cron_example_interval,
		automation_cron_example_weekdays,
		automation_cron_examples,
		automation_cron_label_aria,
		automation_cron_label_placeholder,
		automation_ctrl_s,
		automation_description_aria,
		automation_description_placeholder,
		automation_go_back_aria,
		automation_help_example,
		automation_help_intro,
		automation_help_operations,
		automation_help_preview,
		automation_help_title,
		automation_help_tokens,
		automation_help_trigger,
		automation_manual_trigger,
		automation_manual_trigger_hint,
		automation_name_aria,
		automation_name_placeholder,
		automation_next_aria,
		automation_next_hint_cron,
		automation_next_hint_events,
		automation_next_hint_name,
		automation_next_hint_operations,
		automation_save_aria,
		automation_select_events,
		automation_select_events_hint,
		automation_select_trigger_aria,
		automation_trigger_config,
		automation_trigger_event_desc,
		automation_trigger_intro,
		automation_trigger_manual_desc,
		automation_trigger_schedule_desc,
		automation_trigger_type,
		button_back,
		button_cancel,
		button_next,
		common_saving
	} from '@src/paraglide/messages';
	import { saveAutomation, testAutomation, testUnsavedAutomation } from '../automations-api';
	import { automationBlockReason, type AutomationBlockReason } from '../automation-step-guard';
	import type { AutomationTestResult } from './preview-test.svelte';

	const loadOperationChain = memoizeLazyLoader(() => import('./operation-chain.svelte'));
	const loadPreviewTest = memoizeLazyLoader(() => import('./preview-test.svelte'));

	// ── State ──

	let { data } = $props();

	let isNew = $derived(data.isNew);
	let isLoading = $state(false);
	let isSaving = $state(false);
	let isTesting = $state(false);
	let activeStep = $state(1);
	let testResult: AutomationTestResult | null = $state(null);

	let flow: AutomationFlow = $state(
		untrack(
			() =>
				data.flow ?? {
					id: '',
					name: '',
					description: '',
					active: true,
					trigger: { type: 'event', events: [], collections: [] },
					operations: [],
					createdAt: '',
					updatedAt: '',
					tenantId: ''
				}
		)
	);
	// ── Lifecycle ──

	// ── Save & Test ──

	async function save() {
		// Keyboard save (Ctrl/Cmd+S) bypasses the Next button, so enforce the same
		// completeness rules and jump back to the step that needs attention.
		if (saveBlockReason) {
			toast.warning(blockHint(saveBlockReason));
			activeStep = saveBlockReason === 'operations' ? 2 : 1;
			return;
		}

		isSaving = true;
		try {
			const result = await saveAutomation(flow, isNew);

			if (result.success) {
				toast.success(`Automation ${isNew ? 'created' : 'updated'}`);
				navigateSafely('/config/automations');
			} else {
				toast.error(result.error || result.message || 'Save failed');
			}
		} catch (_err) {
			toast.error('Error saving automation');
		} finally {
			isSaving = false;
		}
	}

	async function testFlow() {
		isTesting = true;
		testResult = null;
		try {
			const result = isNew ? await testUnsavedAutomation(flow) : await testAutomation(flow.id);
			if (result.success) {
				const d = result.data as AutomationTestResult | null | undefined;
				if (d) {
					testResult = d;
					toast[d.status === 'success' ? 'success' : 'warning'](
						`Test ${d.status} in ${d.duration}ms`
					);
				}
			} else {
				toast.error(result.error || result.message || 'Test failed');
			}
		} catch (_err) {
			toast.error('Test error');
		} finally {
			isTesting = false;
		}
	}

	function insertToken(opIndex: number, field: string, token: string) {
		const op = flow.operations[opIndex];
		if (op?.config) {
			const config = op.config as unknown as Record<string, string | undefined>;
			const currentVal = config[field] || '';
			config[field] = currentVal + token;
			toast.info(`Inserted ${token}`);
		}
	}

	const availableTokens = [
		{ value: '{{ entry.title }}', label: 'Entry Title' },
		{ value: '{{ entry.status }}', label: 'Entry Status' },
		{ value: '{{ entry.slug }}', label: 'Entry Slug' },
		{ value: '{{ trigger.event }}', label: 'Trigger Event' },
		{ value: '{{ trigger.collection }}', label: 'Collection Name' },
		{ value: '{{ user.email }}', label: 'Actor Email' },
		{ value: '{{ system.now }}', label: 'Current Timestamp' }
	];

	function handleKeydown(e: KeyboardEvent) {
		if ((e.ctrlKey || e.metaKey) && e.key === 's') {
			e.preventDefault();
			save();
		}
		if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && activeStep === 3) {
			e.preventDefault();
			testFlow();
		}
	}

	// ── Trigger Helpers ──

	function toggleEvent(event: AutomationEvent) {
		if (!flow.trigger.events) {
			flow.trigger.events = [];
		}
		if (flow.trigger.events.includes(event)) {
			flow.trigger.events = flow.trigger.events.filter((e) => e !== event);
		} else {
			flow.trigger.events = [...flow.trigger.events, event];
		}
	}

	function setTriggerType(type: 'event' | 'schedule' | 'manual') {
		flow.trigger.type = type;
	}

	// ── Operation Helpers ──

	function addOperation(type: OperationType) {
		const defaults: Record<OperationType, () => AutomationOperation> = {
			webhook: () => ({
				id: uuidv4(),
				type: 'webhook',
				config: {
					url: '',
					method: 'POST',
					body: '{{ JSON.stringify(entry) }}'
				} as WebhookOperationConfig
			}),
			email: () => ({
				id: uuidv4(),
				type: 'email',
				config: {
					to: '',
					subject: 'Notification: {{ entry.title }}',
					body: '<p>Entry <strong>{{ entry.title }}</strong> was {{ trigger.event }}.</p>'
				} as EmailOperationConfig
			}),
			log: () => ({
				id: uuidv4(),
				type: 'log',
				config: {
					message: '{{ trigger.event }}: {{ entry.title }}',
					level: 'info'
				} as LogOperationConfig
			}),
			set_field: () => ({
				id: uuidv4(),
				type: 'set_field',
				config: { field: '', value: '' } as SetFieldOperationConfig
			}),
			condition: () => ({
				id: uuidv4(),
				type: 'condition',
				config: {
					field: 'status',
					operator: 'equals',
					value: 'publish'
				} as ConditionOperationConfig
			}),
			agentic_task: () => ({
				id: uuidv4(),
				type: 'agentic_task',
				config: {
					taskType: 'summarize',
					prompt: 'Summarize: {{ entry.title }}',
					targetField: 'summary'
				} as AgenticTaskOperationConfig
			})
		};

		flow.operations = [...flow.operations, defaults[type]()];
	}

	function removeOperation(index: number) {
		flow.operations = flow.operations.filter((_, i) => i !== index);
	}

	function moveOperation(index: number, direction: -1 | 1) {
		const newIndex = index + direction;
		if (newIndex < 0 || newIndex >= flow.operations.length) {
			return;
		}
		const ops = [...flow.operations];
		[ops[index], ops[newIndex]] = [ops[newIndex], ops[index]];
		flow.operations = ops;
	}

	// ── Step validation ──

	const flowGuard = $derived({
		name: flow.name,
		triggerType: flow.trigger.type,
		events: flow.trigger.events,
		cron: flow.trigger.cron,
		operationCount: flow.operations.length
	});

	const blockReason = $derived(automationBlockReason({ step: activeStep, ...flowGuard }));

	/** A flow can only be saved when it could actually run end to end. */
	const saveBlockReason = $derived(
		automationBlockReason({ step: 1, ...flowGuard }) ??
			automationBlockReason({ step: 2, ...flowGuard })
	);

	const canProceed = $derived(blockReason === null);

	function blockHint(reason: Exclude<AutomationBlockReason, null>): string {
		switch (reason) {
			case 'name':
				return automation_next_hint_name();
			case 'events':
				return automation_next_hint_events();
			case 'cron':
				return automation_next_hint_cron();
			case 'operations':
				return automation_next_hint_operations();
		}
	}

	/** Explain a disabled Next button instead of leaving new users guessing. */
	const nextHint = $derived(blockReason === null ? null : blockHint(blockReason));

	const steps = [
		{ number: 1, label: 'Trigger', icon: 'mdi:flash-outline' },
		{ number: 2, label: 'Operations', icon: 'mdi:cog-outline' },
		{ number: 3, label: 'Preview', icon: 'mdi:eye-outline' }
	];

	/** Warm the step chunk on tab intent so the first switch does not wait on the network. */
	function warmStep(stepNumber: number) {
		if (stepNumber === 2) void loadOperationChain();
		else if (stepNumber === 3) void loadPreviewTest();
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<AdminPageShell
	title={isNew ? 'New Automation' : `Edit: ${flow.name}`}
	icon="mdi:robot-outline"
	showBackButton={true}
	backUrl="/config/automations"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
>
	{#if isLoading}
		<AdminCard
			class="flex items-center justify-center border border-surface-500/30 py-20 dark:border-surface-500/40"
			data-testid="automation-editor-loading"
		>
			<Loader variant="circle" width="size-12" height="size-12" ariaLabel="Loading automation" />
		</AdminCard>
	{:else}
		<div
			class="flex min-h-0 flex-1 flex-col gap-2.5 sm:gap-4 pt-1.5 sm:pt-2 w-full"
			data-testid="automation-editor"
		>
			<!-- Pinned top: guide + step bar (stays fixed while step content scrolls) -->
			<div class="shrink-0 space-y-2.5 sm:space-y-4">
				<!-- New-user explainer: collapsed by default on mobile (<768px) so trigger config stays above the fold. -->
				<details
					class="group rounded-(--admin-radius-card) border border-tertiary-500/30 bg-tertiary-500/10 dark:border-primary-500/30 dark:bg-primary-500/10"
					open={isNew && (typeof window === 'undefined' || window.innerWidth >= 768)}
					data-testid="automation-how-it-works"
				>
					<summary
						class="flex cursor-pointer list-none items-center gap-2 p-2.5 sm:p-4 text-xs sm:text-sm font-semibold text-(--admin-text-body) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--admin-focus-ring)"
					>
						<iconify-icon
							icon="mdi:lightbulb-on-outline"
							width="20"
							class="shrink-0 text-tertiary-500 dark:text-primary-500"
						></iconify-icon>
						{automation_help_title()}
						<iconify-icon
							icon="mdi:chevron-down"
							width="18"
							class="ms-auto shrink-0 opacity-60 transition-transform group-open:rotate-180"
						></iconify-icon>
					</summary>
					<div
						class="space-y-4 border-t border-tertiary-500/30 px-4 pb-4 pt-4 dark:border-primary-500/30"
					>
						<p class="text-sm text-(--admin-text-body)">{automation_help_intro()}</p>
						<ul class="grid gap-2 sm:grid-cols-3">
							{#each
								[
									{ icon: 'mdi:timer-sand', text: automation_help_trigger() },
									{ icon: 'mdi:playlist-play', text: automation_help_operations() },
									{ icon: 'mdi:eye-check-outline', text: automation_help_preview() }
								] as helpItem (helpItem.icon)
							}
								<li
									class="flex items-start gap-2 rounded border border-tertiary-500/30 bg-(--admin-bg-card) p-3 text-xs text-(--admin-text-body) dark:border-primary-500/30"
								>
									<iconify-icon
										icon={helpItem.icon}
										width="16"
										class="mt-0.5 shrink-0 text-tertiary-500 dark:text-primary-500"
									></iconify-icon>
									<span>{helpItem.text}</span>
								</li>
							{/each}
						</ul>
						<div class="space-y-1 text-xs text-(--admin-text-muted)">
							<p>{automation_help_example()}</p>
							<p>{automation_help_tokens()}</p>
						</div>
					</div>
				</details>

				<!-- Stepper Header -->
				<div
					class="grid grid-cols-3 gap-1.5 sm:flex sm:items-center sm:justify-center sm:gap-2"
					data-testid="automation-stepper"
				>
					{#each steps as step (step.number)}
						<div class="flex items-center gap-2 min-w-0">
							<Button
								variant={activeStep === step.number ? 'tertiary' : 'surface'}
								onclick={() => {
									if (step.number <= activeStep + 1) activeStep = step.number;
								}}
								onpointerenter={() => warmStep(step.number)}
								onfocus={() => warmStep(step.number)}
								disabled={step.number > activeStep + 1}
								aria-current={activeStep === step.number ? 'step' : undefined}
								aria-label={step.label}
								data-testid={`automation-step-${step.number}`}
								rounded
								class="w-full sm:w-auto h-9 sm:h-10 px-2 sm:px-4 text-xs sm:text-sm justify-center gap-1.5 {step.number >
								activeStep + 1
									? 'opacity-50'
									: ''}"
							>
								<iconify-icon icon={step.icon} width="16" class="shrink-0"></iconify-icon>
								<span class="truncate">{step.label}</span>
							</Button>
							{#if step.number < steps.length}
								<iconify-icon
									icon="mdi:chevron-right"
									class="text-lg opacity-30 hidden sm:block"
								></iconify-icon>
							{/if}
						</div>
					{/each}
				</div>
			</div>

			<!-- Scrollable Step Content -->
			<div class="min-h-0 flex-1 overflow-y-auto space-y-3 pb-4 pe-0.5">
				<AdminCard
					class="overflow-hidden border border-(--admin-border-default) bg-(--admin-bg-card)"
				>
					<!-- STEP 1: Trigger -->
					{#if activeStep === 1}
						<div class="p-3 sm:p-6 space-y-4 sm:space-y-6" transition:fade>
							<div class="space-y-3 sm:space-y-4">
								<h3 class="text-base sm:text-xl font-bold flex items-center gap-2">
									<iconify-icon
										icon="mdi:flash-outline"
										class="text-tertiary-500 dark:text-primary-500"
									></iconify-icon>
									{automation_trigger_config()}
								</h3>
								<p class="hidden sm:block text-sm text-(--admin-text-muted)">
									{automation_trigger_intro()}
								</p>

								<!-- Name & Description -->
								<div class="grid grid-cols-1 md:grid-cols-2 gap-4">
									<Input
										bind:value={flow.name}
										label="Automation Name *"
										placeholder={automation_name_placeholder()}
										aria-label={automation_name_aria()}
										data-testid="automation-name"
										required
									/>
									<Input
										bind:value={flow.description}
										label="Description"
										placeholder={automation_description_placeholder()}
										aria-label={automation_description_aria()}
										data-testid="automation-description"
									/>
								</div>

								<hr class="opacity-20" />

								<!-- Trigger Type Selector -->
								<div>
									<span class="block text-sm font-medium mb-2">{automation_trigger_type()}</span>
									<div
										class="grid grid-cols-3 gap-2 sm:gap-3"
										data-testid="automation-trigger-types"
									>
										{#each
											[
												{
													type: 'event',
													label: 'Event Hook',
													icon: 'mdi:flash-outline',
													desc: automation_trigger_event_desc()
												},
												{
													type: 'schedule',
													label: 'Schedule',
													icon: 'mdi:clock-outline',
													desc: automation_trigger_schedule_desc()
												},
												{
													type: 'manual',
													label: 'Manual',
													icon: 'mdi:gesture-tap',
													desc: automation_trigger_manual_desc()
												}
											] as triggerOption (triggerOption.type)
										}
											{const isSelected = $derived(flow.trigger.type === triggerOption.type)}
											<Button
												variant="transparent"
												aria-pressed={isSelected}
												class="flex h-auto flex-col items-center justify-center gap-1 p-2 sm:p-3 text-center border-2 transition-all duration-200 rounded text-(--admin-text-body) {isSelected
													? 'border-tertiary-500 bg-tertiary-500/10 dark:border-primary-500 dark:bg-primary-500/10'
													: 'border-(--admin-border-default) hover:bg-(--admin-bg-chip)'}"
												onclick={() =>
													setTriggerType(triggerOption.type as 'event' | 'schedule' | 'manual')
												}
												aria-label={automation_select_trigger_aria({
													trigger: triggerOption.label
												})}
												data-testid={`automation-trigger-${triggerOption.type}`}
											>
												<iconify-icon
													icon={triggerOption.icon}
													class="text-xl sm:text-2xl"
												></iconify-icon>
												<p class="font-medium text-xs sm:text-sm leading-tight">
													{triggerOption.label}
												</p>
												<p class="hidden sm:block text-[10px] opacity-60">{triggerOption.desc}</p>
											</Button>
										{/each}
									</div>
									<p class="sm:hidden mt-1.5 text-xs text-(--admin-text-muted)">
										{flow.trigger.type === 'event'
											? automation_trigger_event_desc()
											: flow.trigger.type === 'schedule'
												? automation_trigger_schedule_desc()
												: automation_trigger_manual_desc()}
									</p>
								</div>

								<!-- Event Configuration -->
								{#if flow.trigger.type === 'event'}
									<div class="space-y-3" transition:slide>
										<span class="block font-medium">{automation_select_events()}</span>
										<p class="text-xs opacity-60">{automation_select_events_hint()}</p>
										<div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
											{#each AUTOMATION_EVENTS as eventMeta (eventMeta.event)}
												<Checkbox
													variant="card"
													checked={flow.trigger.events?.includes(eventMeta.event)}
													onchange={() => toggleEvent(eventMeta.event)}
													label={eventMeta.label}
													class="w-full"
												>
													{#snippet labelSnippet()}
														<span class="flex w-full items-center gap-3">
															<iconify-icon
																icon={eventMeta.icon}
																class="shrink-0 text-lg"
															></iconify-icon>
															<span class="min-w-0 flex-1 text-sm font-medium">
																{eventMeta.label}
															</span>
															<Badge preset="tonal" color="surface" size="sm" class="shrink-0">
																{eventMeta.category}
															</Badge>
														</span>
													{/snippet}
												</Checkbox>
											{/each}
										</div>
									</div>
								{/if}

								<!-- Schedule Configuration -->
								{#if flow.trigger.type === 'schedule'}
									<div class="space-y-3" transition:slide>
										<div>
											<Input
												bind:value={flow.trigger.cron}
												label="Cron Expression"
												placeholder="*/5 * * * *"
												inputClass="font-mono"
												aria-label={automation_cron_aria()}
											/>
											<p class="text-xs opacity-60 mt-1">
												{automation_cron_examples()} <code>0 9 * * 1-5</code>{' '}
												{automation_cron_example_weekdays()}
												<code>*/15 * * * *</code>
												{automation_cron_example_interval()}
											</p>
										</div>
										<Input
											bind:value={flow.trigger.cronLabel}
											label="Description"
											placeholder={automation_cron_label_placeholder()}
											aria-label={automation_cron_label_aria()}
										/>
									</div>
								{/if}

								<!-- Manual trigger info -->
								{#if flow.trigger.type === 'manual'}
									<div
										class="rounded border border-surface-500/20 bg-surface-500/10 p-4"
										transition:slide
									>
										<div class="flex items-center gap-2 mb-2">
											<iconify-icon
												icon="mdi:information-outline"
												class="text-lg text-tertiary-500 dark:text-primary-500"
											></iconify-icon>
											<span class="font-medium">{automation_manual_trigger()}</span>
										</div>
										<p class="text-sm opacity-70">
											{automation_manual_trigger_hint()}
										</p>
									</div>
								{/if}

								<!-- Active Toggle -->
								<div
									class="p-3 rounded hover:bg-surface-200 dark:hover:bg-surface-700 transition-colors"
								>
									<Checkbox
										bind:checked={flow.active}
										label="Active"
										description="Only active automations will be triggered by events."
									/>
								</div>
							</div>
						</div>
					{/if}

					<!-- STEP 2: Operations (lazy: drag/drop + config forms stay out of the initial chunk) -->
					{#if activeStep === 2}
						<svelte:boundary>
							{const { default: OperationChain } = await loadOperationChain()}
							<OperationChain
								bind:operations={flow.operations}
								{activeStep}
								{availableTokens}
								onAdd={addOperation}
								onRemove={removeOperation}
								onMove={moveOperation}
								onInsertToken={insertToken}
							/>
						</svelte:boundary>
					{/if}

					<!-- STEP 3: Preview & Test (lazy: result renderer + token reference) -->
					{#if activeStep === 3}
						<svelte:boundary>
							{const { default: PreviewTest } = await loadPreviewTest()}
							<PreviewTest
								{flow}
								{isTesting}
								{testResult}
								onTest={testFlow}
								executionLogs={data.executionLogs ?? []}
							/>
						</svelte:boundary>
					{/if}
				</AdminCard>

				{#if nextHint}
					<p
						class="flex items-center gap-1.5 text-xs text-(--admin-text-muted)"
						role="status"
						data-testid="automation-next-hint"
					>
						<iconify-icon icon="mdi:information-outline" width="14" class="shrink-0"></iconify-icon>
						{nextHint}
					</p>
				{/if}
			</div>

			<!-- Footer Navigation (sticky across all steps) -->
			<StickyActions>
				<div
					class="flex w-full items-center justify-center sm:justify-between gap-2"
					data-testid="automation-footer"
				>
					<div class="flex-1 sm:flex-initial">
						{#if activeStep > 1}
							<Button
								variant="surface"
								onclick={() => (activeStep -= 1)}
								aria-label={automation_go_back_aria()}
								data-testid="automation-back"
								class="w-full sm:w-auto h-9 sm:h-10 justify-center"
							>
								<iconify-icon icon="mdi:chevron-left"></iconify-icon>
								{button_back()}
							</Button>
						{:else}
							<Button
								variant="surface"
								onclick={() => navigateSafely('/config/automations')}
								aria-label={automation_cancel_aria()}
								data-testid="automation-cancel"
								class="w-full sm:w-auto h-9 sm:h-10 justify-center"
							>
								{button_cancel()}
							</Button>
						{/if}
					</div>

					<div class="flex flex-1 sm:flex-initial items-center justify-end gap-2">
						{#if activeStep < 3}
							<Button
								variant="primary"
								onclick={() => (activeStep += 1)}
								disabled={!canProceed}
								aria-label={automation_next_aria()}
								data-testid="automation-next"
								class="w-full sm:w-auto h-9 sm:h-10 justify-center"
							>
								{button_next()}
								<iconify-icon icon="mdi:chevron-right"></iconify-icon>
							</Button>
						{:else}
							<Button
								variant="primary"
								onclick={save}
								disabled={isSaving}
								aria-label={automation_save_aria()}
								data-testid="automation-save"
								class="w-full sm:w-auto h-9 sm:h-10 justify-center"
							>
								{#if isSaving}
									<iconify-icon icon="mdi:loading" class="animate-spin"></iconify-icon>
									{common_saving()}
								{:else}
									<iconify-icon icon="mdi:content-save"></iconify-icon>
									{isNew ? 'Create Automation' : 'Save Changes'}
									<span class="text-[10px] opacity-60 ms-1 hidden sm:inline">
										{automation_ctrl_s()}
									</span>
								{/if}
							</Button>
						{/if}
					</div>
				</div>
			</StickyActions>
		</div>
	{/if}
</AdminPageShell>
