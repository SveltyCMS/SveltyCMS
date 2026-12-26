<!--
@file src/routes/(app)/config/webhooks/+page.svelte
@component
**Webhook management** — list, create/edit modal, test, delete with confirm.

Reference route for Testing 2026 ADR: thin UI over webhooks-api + webhooks-utils.

### Features:
- Admin-only (page.server gate)
- Client validation via webhooks-utils
- Mutations via webhooks-api → fetchApi (CSRF automatic)
- showConfirm for delete (no window.confirm)
- Control-risk data-testids only (golden E2E anchors)
-->
<script lang="ts">
	import { untrack } from 'svelte';
	import type { Webhook } from '@src/services/background/webhook-service';
	import { hydration } from '@src/stores/hydration.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import { showConfirm } from '@utils/modal.svelte';
	import { unwrapList } from '@utils/http-client';
	import { generateSecureToken } from '@utils/native-utils';
	import { fade, slide } from 'svelte/transition';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import Input from '@components/ui/input.svelte';
	import Textarea from '@components/ui/textarea.svelte';
	import Tooltip from '@components/ui/tooltip.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import Loader from '@components/ui/loader.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import {
		WEBHOOK_EVENT_TYPES,
		filterWebhooksByQuery,
		validateWebhookDraft,
		validateWebhookUrl,
		type WebhookDraft
	} from './webhooks-utils';
	import {
		deleteWebhook as apiDeleteWebhook,
		listWebhooks,
		saveWebhook as apiSaveWebhook,
		testWebhookDelivery
	} from './webhooks-api';
	import { WEBHOOK_BODY_TEMPLATE_PLACEHOLDERS } from '@src/services/background/webhook-body';
	import {
		automation_webhook_url_placeholder,
		automations_empty_cta,
		button_cancel,
		button_edit,
		button_test,
		common_active,
		config_tile_webhooks,
		twofa_status_disabled,
		usersessions_close_modal,
		webhooks_add,
		webhooks_add_aria,
		webhooks_body_template_hint,
		webhooks_body_template_label,
		webhooks_cancel_editing,
		webhooks_collection_hint,
		webhooks_collection_label,
		webhooks_collection_placeholder,
		webhooks_delete_aria,
		webhooks_delete_title,
		webhooks_delivery_logs,
		webhooks_edit_aria,
		webhooks_edit_configuration,
		webhooks_empty_intro,
		webhooks_empty_title,
		webhooks_name_placeholder,
		webhooks_no_match,
		webhooks_regenerate_secret,
		webhooks_save_aria,
		webhooks_search_aria,
		webhooks_search_placeholder,
		webhooks_secret_hint,
		webhooks_secret_key_aria,
		webhooks_secret_key_label,
		webhooks_send_test_event,
		webhooks_test_aria,
		webhooks_trigger_events,
		webhooks_trigger_events_hint
	} from '@src/paraglide/messages';

	type WebhookRow = Webhook & { hasSecret?: boolean };

	let { data } = $props();

	let webhooks: WebhookRow[] = $state(untrack(() => data.webhooks));
	let isLoading = $state(false);
	let isSaving = $state(false);
	let showModal = $state(false);
	let editingWebhook: Partial<WebhookRow> | null = $state(null);
	let formErrors = $state<Record<string, string>>({});
	let searchQuery = $state('');
	let collectionFilter = $state('');
	let bodyTemplate = $state('');

	const filteredWebhooks = $derived(filterWebhooksByQuery(webhooks, searchQuery));

	async function loadWebhooks() {
		isLoading = true;
		try {
			const result = await listWebhooks();
			if (result.success) {
				webhooks = unwrapList<Webhook>(result);
			} else {
				toast.error(result.message || 'Failed to load webhooks');
			}
		} catch {
			toast.error('Error loading webhooks');
		} finally {
			isLoading = false;
		}
	}

	async function saveWebhook() {
		if (!editingWebhook) return;
		const draft: WebhookDraft = {
			id: editingWebhook.id,
			name: editingWebhook.name || '',
			url: editingWebhook.url || '',
			active: editingWebhook.active !== false,
			events: (editingWebhook.events as string[]) || [],
			secret: editingWebhook.secret,
			collection: collectionFilter,
			bodyTemplate
		};
		const errors = validateWebhookDraft(draft);
		formErrors = errors;
		if (Object.keys(errors).length > 0) {
			toast.warning({ description: Object.values(errors)[0] });
			return;
		}

		isSaving = true;
		try {
			const trimmedSecret = draft.secret?.trim();
			const payload: Partial<Webhook> = {
				...editingWebhook,
				name: draft.name.trim(),
				url: draft.url.trim(),
				active: draft.active,
				events: draft.events as Webhook['events'],
				collection: draft.collection,
				bodyTemplate: draft.bodyTemplate
			};
			// Omit unchanged/blank secret on edit so the server preserves the stored secret.
			if (draft.id && !trimmedSecret) {
				delete payload.secret;
			} else {
				payload.secret = draft.secret;
			}
			const result = await apiSaveWebhook(payload);
			if (result.success) {
				toast.success(`Webhook ${draft.id ? 'updated' : 'created'} successfully`);
				showModal = false;
				formErrors = {};
				await loadWebhooks();
			} else {
				toast.error(result.message || 'Failed to save webhook');
			}
		} catch {
			toast.error('Error saving webhook');
		} finally {
			isSaving = false;
		}
	}

	function confirmDelete(webhook: Webhook) {
		showConfirm({
			title: 'Delete Webhook',
			body: `Delete webhook <strong>${webhook.name}</strong>? Outbound deliveries will stop.`,
			onConfirm: async () => {
				try {
					const result = await apiDeleteWebhook(webhook.id);
					if (result.success) {
						toast.success('Webhook deleted');
						await loadWebhooks();
					} else {
						toast.error(result.message || 'Failed to delete');
					}
				} catch {
					toast.error('Error deleting webhook');
				}
			}
		});
	}

	async function testWebhook(webhook: Webhook) {
		toast.info(`Sending test payload to ${webhook.name}...`);
		try {
			const result = await testWebhookDelivery(webhook.id);
			if (result.success) {
				toast.success('Test webhook sent successfully!');
			} else {
				toast.error(result.message || 'Webhook test failed');
			}
		} catch {
			toast.error('Error testing webhook');
		}
	}

	function openAddModal() {
		editingWebhook = {
			name: '',
			url: '',
			active: true,
			events: ['entry:publish'],
			secret: generateSecureToken(16)
		};
		collectionFilter = '';
		bodyTemplate = '';
		formErrors = {};
		showModal = true;
	}

	function openEditModal(webhook: WebhookRow) {
		editingWebhook = { ...webhook, secret: '' };
		collectionFilter = webhook.collection ?? '';
		bodyTemplate = webhook.bodyTemplate ?? '';
		formErrors = {};
		showModal = true;
	}

	function toggleEvent(event: string) {
		if (!editingWebhook) return;
		const events = editingWebhook.events || [];
		if (events.includes(event as never)) {
			editingWebhook.events = events.filter((e) => e !== event);
		} else {
			editingWebhook.events = [...events, event as never];
		}
	}
</script>

<AdminPageShell
	title={config_tile_webhooks()}
	icon="mdi:webhook"
	showBackButton={true}
	backUrl="/config"
	fullHeight={true}
	flushContent={true}
	titleCompact={true}
>
	<div data-testid="webhooks-page" class="flex min-h-0 flex-1 flex-col -mt-1 sm:mt-0">
		{#if !isLoading && webhooks.length > 0}
			<div class="shrink-0 pb-2 sm:pb-3">
				<Input
					type="search"
					bind:value={searchQuery}
					placeholder={webhooks_search_placeholder()}
					aria-label={webhooks_search_aria()}
					data-testid="webhooks-search"
					class="w-full sm:max-w-md"
				/>
			</div>
		{/if}

		<div class="min-h-0 flex-1 overflow-y-auto pb-4 pe-0.5">
			{#if isLoading}
				<AdminCard
					class="p-6 border border-(--admin-border-default) bg-(--admin-bg-card) backdrop-blur-md shadow-xs"
				>
					<div
						class="flex flex-col items-center justify-center py-20"
						data-testid="webhooks-loading"
					>
						<Loader variant="text" lines={2} lastLineWidth="50%" ariaLabel="Loading webhooks" />
					</div>
				</AdminCard>
			{:else}
				{#if webhooks.length === 0}
					<div in:fade>
						<AdminCard
							class="p-12 text-center border-2 border-dashed border-(--admin-border-default) bg-(--admin-bg-card) backdrop-blur-md shadow-xs"
							data-testid="webhooks-empty"
						>
							<iconify-icon icon="mdi:webhook-off" class="text-6xl mb-4 opacity-20"></iconify-icon>
							<h3 class="h3 font-bold">{webhooks_empty_title()}</h3>
							<p class="mb-6 opacity-60">{webhooks_empty_intro()}</p>
							<Button
								variant="tertiary"
								onclick={openAddModal}
								aria-label={webhooks_add_aria()}
								data-testid="webhooks-empty-cta"
							>
								{automations_empty_cta()}
							</Button>
						</AdminCard>
					</div>
				{:else if filteredWebhooks.length === 0}
					<AdminCard class="p-8 text-center" data-testid="webhooks-search-empty">
						<p class="opacity-60">{webhooks_no_match()}</p>
					</AdminCard>
				{:else}
					<div in:fade>
						<AdminCard
							class="p-3 sm:p-6 border border-(--admin-border-default) bg-(--admin-bg-card) backdrop-blur-md shadow-xs space-y-3 sm:space-y-4"
							data-testid="webhooks-list"
						>
							<div class="grid gap-3 sm:gap-4">
								{#each filteredWebhooks as webhook (webhook.id)}
									<AdminCard
										class="p-4 flex flex-col md:flex-row items-start md:items-center justify-between gap-4 hover:border-tertiary-500 dark:hover:border-primary-500 transition-colors"
										data-testid={`webhook-card-${webhook.id}`}
										data-webhook-name={webhook.name}
									>
										<div class="flex-1 min-w-0">
											<div class="flex items-center gap-2 mb-1">
												<span class="font-bold text-lg truncate">{webhook.name}</span>
												{#if webhook.active}
													<Badge variant="success" size="sm" class="uppercase">
														{common_active()}
													</Badge>
												{:else}
													<Badge preset="tonal" color="surface" size="sm" class="uppercase">
														{twofa_status_disabled()}
													</Badge>
												{/if}
											</div>
											<div class="text-xs font-mono opacity-60 truncate mb-2">{webhook.url}</div>
											<div class="flex flex-wrap gap-1">
												{#each webhook.events as event (event)}
													<Badge preset="tonal" color="primary" size="sm">{event}</Badge>
												{/each}
											</div>
										</div>

										<div
											class="flex items-center gap-2 w-full md:w-auto mt-2 md:mt-0 pt-4 md:pt-0 border-t md:border-t-0 border-(--admin-border-default)"
										>
											<Button
												variant="surface"
												onclick={() => testWebhook(webhook as Webhook)}
												title={webhooks_send_test_event()}
												aria-label={webhooks_test_aria({ name: webhook.name })}
												data-testid="webhook-test"
												size="sm"
											>
												<iconify-icon icon="mdi:send-outline"></iconify-icon>
												<span class="hidden sm:inline">{button_test()}</span>
											</Button>
											<Button
												variant="surface"
												onclick={() => openEditModal(webhook)}
												title={webhooks_edit_configuration()}
												aria-label={webhooks_edit_aria({ name: webhook.name })}
												data-testid="webhook-edit"
												size="sm"
											>
												<iconify-icon icon="mdi:pencil-outline"></iconify-icon>
												<span class="hidden sm:inline">{button_edit()}</span>
											</Button>
											<Button
												variant="error"
												onclick={() => confirmDelete(webhook)}
												title={webhooks_delete_title()}
												aria-label={webhooks_delete_aria({ name: webhook.name })}
												data-testid="webhook-delete"
												size="sm"
											>
												<iconify-icon icon="mdi:trash-can-outline"></iconify-icon>
											</Button>
										</div>
									</AdminCard>
								{/each}
							</div>
						</AdminCard>
					</div>
				{/if}
			{/if}
		</div>
	</div>

	<StickyActions>
		<div class="flex w-full items-center justify-center gap-2 sm:justify-end">
			<Button
				variant="ghost"
				size="sm"
				href="/config/webhooks/logs"
				data-preload="hover"
				data-testid="webhooks-logs-link"
				leadingIcon="mdi:clipboard-text-outline"
				class="h-9 shrink-0 whitespace-nowrap sm:h-10 sm:px-4"
			>
				{webhooks_delivery_logs()}
			</Button>
			<!-- Disabled in the server HTML: `onclick` only exists after hydration. -->
			<Button
				variant="primary"
				size="sm"
				onclick={openAddModal}
				aria-label={webhooks_add_aria()}
				leadingIcon="mdi:plus"
				disabled={!hydration.hydrated}
				data-testid="webhooks-add"
				class="h-9 flex-1 whitespace-nowrap sm:h-10 sm:flex-none sm:px-4"
			>
				{webhooks_add()}
			</Button>
		</div>
	</StickyActions>
</AdminPageShell>

{#if showModal && editingWebhook}
	{const activeWebhook = $derived(editingWebhook)}
	<div
		class="fixed inset-0 z-1000 flex items-center justify-center p-4 bg-(--admin-bg-backdrop) backdrop-blur-sm"
		transition:fade
		role="presentation"
		data-testid="webhooks-modal-backdrop"
	>
		<div transition:slide class="w-full max-w-2xl">
			<AdminCard
				class="w-full overflow-hidden shadow-2xl"
				role="dialog"
				aria-modal="true"
				aria-labelledby="webhook-modal-title"
				data-testid="webhooks-modal"
			>
				<header
					class="p-4 border-b border-(--admin-border-default) flex justify-between items-center bg-(--admin-bg-page)"
				>
					<h3 id="webhook-modal-title" class="h3 font-bold">
						{activeWebhook.id ? 'Edit Webhook' : 'Add New Webhook'}
					</h3>
					<Button
						variant="ghost"
						onclick={() => (showModal = false)}
						aria-label={usersessions_close_modal()}
						size="sm"
						data-testid="webhook-modal-close"
					>
						<iconify-icon icon="mdi:close" class="text-xl"></iconify-icon>
					</Button>
				</header>

				<section class="p-6 space-y-4 max-h-[70vh] overflow-y-auto">
					<div class="space-y-1">
						<div class="flex items-center gap-1.5">
							<label for="webhook-name-input" class="text-sm font-semibold">Webhook Name</label>
							<Tooltip
								title="Human-readable identifier for this webhook (e.g., Slack Alerts, Shopify Sync)"
							>
								<HelpIcon ariaLabel="Webhook name information" />
							</Tooltip>
						</div>
						<Input
							id="webhook-name-input"
							type="text"
							placeholder={webhooks_name_placeholder()}
							bind:value={activeWebhook.name}
							error={formErrors.name}
							data-testid="webhook-name"
						/>
					</div>

					<div class="space-y-1">
						<div class="flex items-center gap-1.5">
							<label for="webhook-url-input" class="text-sm font-semibold">Payload URL</label>
							<Tooltip
								title="The HTTPS destination server endpoint that receives POST JSON payloads (HTTP allowed on localhost)"
							>
								<HelpIcon ariaLabel="Payload URL information" />
							</Tooltip>
						</div>
						<Input
							id="webhook-url-input"
							type="url"
							placeholder={automation_webhook_url_placeholder()}
							bind:value={activeWebhook.url}
							oninput={() => {
								if (formErrors.url) {
									const err = validateWebhookUrl(activeWebhook.url || '');
									if (err) formErrors.url = err;
									else delete formErrors.url;
								}
							}}
							error={formErrors.url}
							data-testid="webhook-url"
						/>
					</div>

					<div class="grid grid-cols-1 md:grid-cols-2 gap-4">
						<div class="space-y-1">
							<div class="flex items-center gap-1.5">
								<span class="text-sm font-semibold">
									{webhooks_secret_key_label()}
								</span>
								<Tooltip
									title="HMAC-SHA256 signature token used in the X-Hub-Signature header to verify payload integrity"
								>
									<HelpIcon ariaLabel="Secret key information" />
								</Tooltip>
							</div>
							<div class="flex gap-1">
								<Input
									type="text"
									bind:value={activeWebhook.secret}
									placeholder={
										activeWebhook.hasSecret ? '•••••••• (saved — leave blank to keep)' : ''
									}
									aria-label={webhooks_secret_key_aria()}
									inputClass="font-mono text-xs"
									class="flex-1"
									data-testid="webhook-secret"
								/>
								<Button
									variant="ghost"
									onclick={() => activeWebhook && (activeWebhook.secret = generateSecureToken(16))}
									aria-label={webhooks_regenerate_secret()}
									data-testid="webhook-regenerate-secret"
								>
									<iconify-icon icon="mdi:refresh"></iconify-icon>
								</Button>
							</div>
							<p class="text-[10px] opacity-60 mt-1 italic">
								{webhooks_secret_hint()}
							</p>
						</div>

						<div class="space-y-2 pt-6">
							<Checkbox bind:checked={activeWebhook.active} label="Active (Enabled)" />
						</div>
					</div>

					<hr class="opacity-30" />

					<div class="space-y-2" data-testid="webhook-events">
						<div class="flex items-center gap-1.5">
							<span class="block font-bold">{webhooks_trigger_events()}</span>
							<Tooltip
								title="Select one or more content and media events that will trigger this webhook to fire"
							>
								<HelpIcon ariaLabel="Trigger events information" />
							</Tooltip>
						</div>
						{#if formErrors.events}
							<p class="text-sm text-error-500" role="alert">{formErrors.events}</p>
						{/if}
						<p class="text-xs opacity-60 mb-2">{webhooks_trigger_events_hint()}</p>
						<div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
							{#each WEBHOOK_EVENT_TYPES as event (event)}
								<div
									class="hover:bg-surface-200 dark:hover:bg-surface-700 p-2 rounded transition-colors"
								>
									<Checkbox
										checked={activeWebhook.events?.includes(event as never) ?? false}
										onchange={() => toggleEvent(event)}
										label={event}
									/>
								</div>
							{/each}
						</div>
					</div>

					<hr class="opacity-30" />

					<div class="space-y-1" data-testid="webhook-collection-field">
						<label for="webhook-collection-input" class="text-sm font-semibold">
							{webhooks_collection_label()}
						</label>
						<Input
							id="webhook-collection-input"
							type="text"
							placeholder={webhooks_collection_placeholder()}
							bind:value={collectionFilter}
							error={formErrors.collection}
							data-testid="webhook-collection"
						/>
						<p class="text-xs opacity-60 text-start">{webhooks_collection_hint()}</p>
					</div>

					<div class="space-y-1" data-testid="webhook-body-template-field">
						<label for="webhook-body-template-input" class="text-sm font-semibold">
							{webhooks_body_template_label()}
						</label>
						<Textarea
							id="webhook-body-template-input"
							rows={6}
							textareaClass="font-mono text-xs"
							bind:value={bodyTemplate}
							error={formErrors.bodyTemplate}
							data-testid="webhook-body-template"
						/>
						<p class="text-xs opacity-60 text-start">
							{webhooks_body_template_hint()}
							<code class="font-mono">{WEBHOOK_BODY_TEMPLATE_PLACEHOLDERS.join(' ')}</code>
						</p>
					</div>
				</section>

				<footer
					class="p-4 border-t border-(--admin-border-default) flex justify-end gap-2 bg-(--admin-bg-page)"
				>
					<Button
						variant="ghost"
						onclick={() => (showModal = false)}
						aria-label={webhooks_cancel_editing()}
						data-testid="webhook-cancel"
					>
						{button_cancel()}
					</Button>
					<Button
						variant="tertiary"
						disabled={isSaving}
						onclick={saveWebhook}
						aria-label={webhooks_save_aria()}
						loading={isSaving}
						data-testid="webhook-save"
					>
						{#if !isSaving}
							<iconify-icon icon="mdi:content-save"></iconify-icon>
						{/if}
						<span>
							{isSaving ? 'Saving...' : activeWebhook.id ? 'Save Changes' : 'Create Webhook'}
						</span>
					</Button>
				</footer>
			</AdminCard>
		</div>
	</div>
{/if}
