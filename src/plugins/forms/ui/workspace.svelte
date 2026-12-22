<!--
  @file src/plugins/forms/ui/workspace.svelte
  @component
  **Forms admin workspace (plugin_workspace overlay).**
  Lists form definitions, shows the target collection and generates the
  copy-paste embed for the existing `POST /api/forms/:collection` endpoint.

  ### Features:
  - Definition selector from `plugin_forms_definitions`
  - Target collection, slug and enabled state per definition
  - Embed snippet with the invisible honeypot and schema-field note
  - Explicit `formEnabled: true` requirement callout
  - Copy-to-clipboard action with accessible names and logical properties
-->

<script lang="ts">
	import { pluginWorkspace } from '@stores/plugin-workspace.svelte';
	import { toast } from '@src/stores/toast.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import AdminPageShell from '@components/admin-page-shell.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Button from '@components/ui/button.svelte';
	import {
		buildFormsEmbedSnippet,
		FORMS_DEFINITIONS_COLLECTION,
		parseFormsFields
	} from '../forms-definition';

	interface DefinitionRow {
		_id: string;
		name?: string;
		slug?: string;
		targetCollection?: string;
		fields?: unknown;
		enabled?: boolean;
	}

	type CaptchaProvider = 'turnstile' | 'hcaptcha';

	interface CaptchaConfig {
		provider: CaptchaProvider;
		siteKey: string;
	}

	function isRecord(value: unknown): value is Record<string, unknown> {
		return typeof value === 'object' && value !== null && !Array.isArray(value);
	}

	function toDefinitionRow(value: unknown): DefinitionRow | null {
		if (!isRecord(value)) return null;
		const id = value._id;
		if (typeof id !== 'string' || id.length === 0) return null;

		const row: DefinitionRow = { _id: id };
		if (typeof value.name === 'string') row.name = value.name;
		if (typeof value.slug === 'string') row.slug = value.slug;
		if (typeof value.targetCollection === 'string') row.targetCollection = value.targetCollection;
		if (typeof value.enabled === 'boolean') row.enabled = value.enabled;
		row.fields = value.fields;
		return row;
	}

	let definitions = $state<DefinitionRow[]>([]);
	let selectedId = $state('');
	let busy = $state(false);
	let loadError = $state('');
	let captchaConfig = $state<CaptchaConfig | null>(null);
	let loadedOnce = false;

	const active = $derived(pluginWorkspace.activePluginId === 'forms');
	const selected = $derived(
		definitions.find((definition) => definition._id === selectedId) ?? null
	);
	const selectedFields = $derived(selected ? parseFormsFields(selected.fields) : []);
	const embedSnippet = $derived.by(() => {
		if (!selected?.targetCollection || selectedFields.length === 0) return '';
		return buildFormsEmbedSnippet(
			{
				targetCollection: selected.targetCollection,
				fields: selectedFields
			},
			captchaConfig ? { captcha: captchaConfig } : {}
		);
	});

	function readCaptchaConfig(value: unknown): CaptchaConfig | null {
		if (!isRecord(value)) return null;
		const settings = isRecord(value.settings) ? value.settings : value;
		const provider = settings.provider;
		const siteKey = settings.siteKey;
		if (provider !== 'turnstile' && provider !== 'hcaptcha') return null;
		if (typeof siteKey !== 'string' || siteKey.trim().length === 0) return null;
		return { provider, siteKey: siteKey.trim() };
	}

	async function loadCaptchaConfig(): Promise<void> {
		try {
			const res = await fetch('/api/plugin-settings/captcha', {
				headers: { Accept: 'application/json' }
			});
			if (!res.ok) return;
			const payload: unknown = await res.json().catch(() => null);
			captchaConfig = isRecord(payload) ? readCaptchaConfig(payload.data) : null;
		} catch {
			// The CAPTCHA plugin may be absent or unconfigured; the embed stays valid without it.
			captchaConfig = null;
		}
	}

	async function loadDefinitions(): Promise<void> {
		busy = true;
		loadError = '';
		try {
			const res = await fetch(
				`/api/collections/${FORMS_DEFINITIONS_COLLECTION}?limit=100&sort=-updatedAt`,
				{ headers: { Accept: 'application/json' } }
			);
			const payload: unknown = await res.json().catch(() => null);
			if (!res.ok || (isRecord(payload) && payload.success === false)) {
				const message =
					isRecord(payload) && typeof payload.message === 'string'
						? payload.message
						: `Request failed (${res.status})`;
				loadError = message;
				toast.error('Could not load form definitions');
				return;
			}
			const rows = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
			definitions = rows.map(toDefinitionRow).filter((row): row is DefinitionRow => row !== null);
			if (!selectedId && definitions.length > 0) selectedId = definitions[0]._id;
		} catch {
			loadError = 'Network error while loading form definitions.';
			toast.error('Could not load form definitions');
		} finally {
			busy = false;
		}
	}

	async function copyEmbed(): Promise<void> {
		if (!embedSnippet) return;
		try {
			const clipboard = navigator.clipboard;
			if (!clipboard || typeof clipboard.writeText !== 'function') {
				toast.error('Clipboard is unavailable in this browser');
				return;
			}
			await clipboard.writeText(embedSnippet);
			toast.success('Embed snippet copied');
		} catch {
			toast.error('Could not copy the embed snippet');
		}
	}

	$effect(() => {
		const isActive = pluginWorkspace.activePluginId === 'forms';
		if (!isActive) {
			loadedOnce = false;
			return;
		}
		if (loadedOnce) return;
		loadedOnce = true;
		void loadDefinitions();
		void loadCaptchaConfig();
	});
</script>

{#if active}
	<AdminPageShell title="Forms" titleBorderless={false}>
		{#snippet actions()}
			<Button variant="ghost" onclick={() => pluginWorkspace.close()}>Close</Button>
		{/snippet}

		<div class="mx-auto w-full max-w-4xl space-y-4">
			<AdminCard class="p-4 sm:p-6">
				<h2 class="text-base font-semibold">How submissions work</h2>
				<p class="mt-2 text-sm text-(--admin-text-muted)">
					Forms adds no public endpoint. The embed below posts to the existing
					<code class="rounded bg-(--admin-bg-chip) px-1 py-0.5 text-xs">
						{'/api/forms/<collection>'}
					</code>
					handler, which stores submissions in the target collection.
				</p>
				<p class="mt-3 rounded border border-warning-500/40 bg-warning-500/10 p-3 text-sm">
					The target collection must set <code class="font-semibold">formEnabled: true</code> in its
					schema. Without that opt-in the endpoint returns 404, and only schema-declared fields are
					accepted.
				</p>
			</AdminCard>

			<AdminCard class="p-4 sm:p-6">
				{#if busy && definitions.length === 0}
					<p class="py-8 text-center text-sm text-(--admin-text-muted)" role="status">
						Loading form definitions…
					</p>
				{:else if loadError}
					<div class="py-8 text-center" role="alert">
						<p class="text-sm text-error-500">{loadError}</p>
						<Button variant="tertiary" size="sm" class="mt-3" onclick={loadDefinitions}>
							Retry
						</Button>
					</div>
				{:else if definitions.length === 0}
					<p class="py-8 text-center text-sm text-(--admin-text-muted)">
						No form definitions yet. Create one in the
						<a
							class="underline"
							href="/collections/{FORMS_DEFINITIONS_COLLECTION}"
							data-preload="hover"
						>
							{FORMS_DEFINITIONS_COLLECTION}
						</a>
						collection.
					</p>
				{:else}
					<div class="mb-4 flex flex-wrap gap-2" role="group" aria-label="Form definitions">
						{#each definitions as definition (definition._id)}
							<button
								type="button"
								aria-pressed={definition._id === selectedId}
								aria-label={`View form definition ${definition.name ?? definition._id}`}
								class="rounded border px-3 py-1.5 text-sm {definition._id === selectedId
									? 'border-tertiary-500 bg-primary-500/10 font-medium'
									: 'border-(--admin-border-default)'}"
								onclick={() => (selectedId = definition._id)}
							>
								{definition.name ?? definition._id}
								<span class="ms-2 text-xs text-(--admin-text-muted)">
									{definition.targetCollection ?? 'no target'}
								</span>
							</button>
						{/each}
					</div>

					{#if selected}
						<div class="mb-3 flex flex-wrap items-center gap-2">
							<span class="text-sm text-(--admin-text-muted)">
								Slug: <code>{selected.slug ?? '—'}</code>
							</span>
							<span class="text-sm text-(--admin-text-muted)">
								Target: <code>{selected.targetCollection ?? '—'}</code>
							</span>
							<Badge variant={selected.enabled === true ? 'success' : 'warning'} size="sm">
								{selected.enabled === true ? 'Enabled' : 'Disabled'}
							</Badge>
						</div>

						<section aria-label="Embed snippet">
							<div class="mb-2 flex flex-wrap items-center justify-between gap-2">
								<h3 class="text-sm font-semibold">Embed snippet</h3>
								<Button
									variant="tertiary"
									size="sm"
									disabled={busy || !embedSnippet}
									aria-label="Copy embed snippet"
									onclick={copyEmbed}
								>
									Copy embed snippet
								</Button>
							</div>

							{#if embedSnippet}
								<pre
									class="overflow-x-auto rounded border border-(--admin-border-default) bg-(--admin-bg-chip) p-3 text-xs"
								><code
										>{embedSnippet}</code
									></pre>
							{:else}
								<p class="rounded border border-warning-500/40 bg-warning-500/10 p-3 text-sm">
									{selected?.targetCollection
										? 'Add at least one field to this definition to generate the embed.'
										: 'Add a target collection to this definition to generate the embed.'}
								</p>
							{/if}
						</section>
					{/if}
				{/if}
			</AdminCard>
		</div>
	</AdminPageShell>
{/if}
