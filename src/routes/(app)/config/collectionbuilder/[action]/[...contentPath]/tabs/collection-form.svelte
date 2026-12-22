<!--
@file src/routes/(app)/config/collectionbuilder/[action]/[...contentPath]/tabs/collection-form.svelte
@component Collection Definition — Tab 1: name, db_name, description, icon
 -->
<script lang="ts">
	import { untrack } from 'svelte';
	import {
		builder_help_collection_tags,
		builder_help_dbname,
		builder_help_definition,
		builder_help_description,
		builder_help_favorite,
		builder_help_icon,
		builder_help_identity,
		builder_help_name,
		builder_help_org_tags,
		builder_help_revisions,
		builder_help_suggested_tags,
		builder_help_visual,
		builder_tip_def_dbname,
		builder_tip_def_description,
		builder_tip_def_favorite,
		builder_tip_def_icon,
		builder_tip_def_identity,
		builder_tip_def_name,
		builder_tip_def_revisions,
		builder_tip_def_step,
		builder_tip_def_suggested_tags,
		builder_tip_def_tags,
		builder_tip_def_tags_input,
		builder_tip_def_visual,
		collection_description_placeholder,
		collection_name,
		collection_name_placeholder,
		collection_tags_aria,
		collection_tags_comma_hint,
		collection_tags_label,
		collection_tags_placeholder,
		collection_tags_remove_aria,
		collection_tags_suggested,
		collection_tags_suggested_add_aria,
		collection_favorite_add_aria,
		collection_favorite_favorited_aria,
		collection_favorite_heading,
		collection_favorite_hint,
		collection_form_db_name,
		collection_form_db_name_aria,
		collection_form_db_name_hint,
		collection_form_definition,
		collection_form_identity,
		collection_form_intro,
		collection_form_org_tags,
		collection_form_revisions,
		collection_form_revisions_help,
		collection_form_revisions_limit,
		collection_form_revisions_limit_help,
		collection_form_visual,
		collectionname_description,
		collectionname_labelicon
	} from '@src/paraglide/messages';

	import { collections, setCollection } from '@src/stores/collection-store.svelte';
	import {
		DEFAULT_REVISION_LIMIT,
		MAX_REVISION_LIMIT,
		MIN_REVISION_LIMIT
	} from '@src/content/revision-defaults';
	import IconifyIconsPicker from '@src/components/iconify-icons-picker.svelte';
	import Input from '@src/components/ui/input.svelte';
	import Toggle from '@src/components/ui/toggle.svelte';
	import Button from '@src/components/ui/button.svelte';
	import AdminCard from '@components/admin-card.svelte';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import { collectionMetadata, getTagColor } from '@src/stores/collection-store.svelte';

	let { data = $bindable(null), syncKey = '' } = $props();

	let searchQuery = $state('');
	let selectedIcon = $state(data?.icon || collections.active?.icon || 'bi:collection');

	let name = $state(data?.name ?? '');
	let description = $state(data?.description ?? '');
	// New drafts are seeded revision-enabled by the editor route; an existing
	// collection without the flag stays off until an editor turns it on.
	let revisionEnabled = $state(data?.revision === true);
	let revisionLimit = $state<number | undefined>(
		typeof data?.revisionLimit === 'number' ? data.revisionLimit : DEFAULT_REVISION_LIMIT
	);
	// One-time mount seed: the sync effect below owns every later `syncKey` change.
	let lastSyncedKey = $state<string | null>(untrack(() => syncKey));

	const targetId = $derived(
		String(
			data?._id || collections.active?._id || (name ? name.toLowerCase().replace(/\s+/g, '_') : '')
		)
	);
	let tagsInput = $state('');
	const currentTags = $derived(targetId ? collectionMetadata.getTags(targetId) : []);
	const isFavorite = $derived(targetId ? collectionMetadata.isFavorite(targetId) : false);
	const allWorkspaceTags = $derived(collectionMetadata.getAllUniqueTags());
	const suggestedTags = $derived(allWorkspaceTags.filter((t) => !currentTags.includes(t)));

	$effect(() => {
		if (targetId) {
			tagsInput = collectionMetadata.getTags(targetId).join(', ');
		}
	});

	function handleTagsBlur() {
		if (!targetId) return;
		const parsed = tagsInput
			.split(',')
			.map((t) => t.trim())
			.filter(Boolean);
		collectionMetadata.setTags(targetId, parsed);
		tagsInput = parsed.join(', ');
	}

	function removeTag(tag: string) {
		if (!targetId) return;
		collectionMetadata.removeTag(targetId, tag);
		tagsInput = collectionMetadata.getTags(targetId).join(', ');
	}

	function addSuggestedTag(tag: string) {
		if (!targetId) return;
		collectionMetadata.addTag(targetId, tag);
		tagsInput = collectionMetadata.getTags(targetId).join(', ');
	}

	function toggleFavorite() {
		if (!targetId) return;
		collectionMetadata.toggleFavorite(targetId);
	}

	// Sync from route-loaded data when target changes
	$effect(() => {
		const currentSyncKey = syncKey;

		if (currentSyncKey && currentSyncKey !== lastSyncedKey) {
			lastSyncedKey = currentSyncKey;
			const fromData = untrack(() => data);
			const fromStore = untrack(() => collections.active);
			name = fromData?.name ?? '';
			description = fromData?.description ?? '';
			revisionEnabled = fromData?.revision === true;
			revisionLimit =
				typeof fromData?.revisionLimit === 'number'
					? fromData.revisionLimit
					: DEFAULT_REVISION_LIMIT;
			const iconValue =
				(fromData?.icon != null && String(fromData.icon).trim()) ||
				(fromStore?.icon != null && String(fromStore.icon).trim()) ||
				'bi:collection';
			selectedIcon = iconValue;
		}
	});

	let isDbNameManuallyEdited = $state(!!(data?._id || collections.active?._id));
	let dbNameValue = $state(data?._id || collections.active?._id || '');

	$effect(() => {
		if (!isDbNameManuallyEdited) {
			dbNameValue = name
				? name
						.toLowerCase()
						.replace(/\s+/g, '_')
						.replace(/[^a-z0-9_]/g, '')
				: '';
		}
	});

	function handleDbNameInput(e: Event) {
		const target = e.target as HTMLInputElement;
		dbNameValue = target.value.toLowerCase().replace(/[^a-z0-9_]/g, '');
		isDbNameManuallyEdited = true;
	}

	function handleDbNameBlur() {
		if (!dbNameValue.trim()) {
			isDbNameManuallyEdited = false;
			dbNameValue = name
				? name
						.toLowerCase()
						.replace(/\s+/g, '_')
						.replace(/[^a-z0-9_]/g, '')
				: '';
		}
	}

	/** Keep the author-typed limit inside the range the server will enforce. */
	function normalizeRevisionLimit(value: unknown): number {
		if (
			value === null ||
			value === undefined ||
			(typeof value === 'string' && value.trim() === '')
		) {
			return DEFAULT_REVISION_LIMIT;
		}
		const numeric = Number(value);
		if (!Number.isFinite(numeric)) return DEFAULT_REVISION_LIMIT;
		return Math.min(MAX_REVISION_LIMIT, Math.max(MIN_REVISION_LIMIT, Math.trunc(numeric)));
	}

	function handleRevisionLimitBlur() {
		revisionLimit = normalizeRevisionLimit(revisionLimit);
	}

	const effectiveRevisionLimit = $derived(normalizeRevisionLimit(revisionLimit));

	// Sync all fields into the collection store (include slug for save action)
	$effect(() => {
		const currentName = name;
		const currentDbName = dbNameValue;
		const currentDescription = description;
		const currentIcon = selectedIcon || 'bi:collection';
		const currentRevision = revisionEnabled;
		const currentRevisionLimit = effectiveRevisionLimit;
		const currentSlug = currentDbName
			? currentName
					.toLowerCase()
					.replace(/\s+/g, '-')
					.replace(/[^a-z0-9-]/g, '')
			: '';

		untrack(() => {
			const base = collections.active ?? {
				name: '',
				icon: 'bi:collection',
				status: 'unpublish',
				fields: [],
				slug: ''
			};
			if (
				base.name === currentName &&
				base._id === currentDbName &&
				base.description === currentDescription &&
				base.icon === currentIcon &&
				base.slug === currentSlug &&
				base.revision === currentRevision &&
				base.revisionLimit === currentRevisionLimit
			)
				return;

			setCollection({
				...base,
				_id: currentDbName,
				name: currentName,
				description: currentDescription,
				icon: currentIcon,
				slug: currentSlug || base.slug,
				revision: currentRevision,
				revisionLimit: currentRevisionLimit
			});
		});
	});
</script>

<div class="space-y-3 sm:space-y-6">
	<!-- Section Header -->
	<div class="flex items-center gap-2.5 sm:gap-3">
		<div
			class="flex size-8 sm:size-10 shrink-0 items-center justify-center rounded bg-tertiary-500/10 text-tertiary-500 dark:bg-primary-900/20 dark:text-primary-500"
		>
			<iconify-icon icon="mdi:information-outline" width="20" class="sm:text-[24px]"></iconify-icon>
		</div>
		<div class="min-w-0">
			<div class="flex items-center gap-2">
				<h2 class="text-base sm:text-xl font-bold text-(--admin-text-body)">
					{collection_form_definition()}
				</h2>
				<SystemTooltip title={builder_tip_def_step()}>
					<HelpIcon ariaLabel={builder_help_definition()} />
				</SystemTooltip>
			</div>
			<p class="hidden sm:block text-sm text-(--admin-text-muted)">
				{collection_form_intro()}
			</p>
		</div>
	</div>

	<div class="grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-6">
		<!-- Left: Name & Database ID -->
		<AdminCard class="p-3 sm:p-6">
			<div class="flex items-center justify-between mb-4">
				<h3 class="text-base font-semibold text-(--admin-text-body) flex items-center gap-2">
					<iconify-icon icon="mdi:form-textbox" width="18" class="text-tertiary-500"></iconify-icon>
					{collection_form_identity()}
				</h3>
				<SystemTooltip title={builder_tip_def_identity()}>
					<HelpIcon ariaLabel={builder_help_identity()} />
				</SystemTooltip>
			</div>

			<div class="space-y-4">
				<div class="space-y-2">
					<div class="flex items-center gap-1.5">
						<label
							for="collection-name-input"
							class="text-sm font-medium leading-none text-(--admin-text-muted)"
						>
							{collection_name()}
						</label>
						<span class="text-error-500" aria-hidden="true">*</span>
						<SystemTooltip title={builder_tip_def_name()}>
							<HelpIcon ariaLabel={builder_help_name()} />
						</SystemTooltip>
					</div>
					<Input
						id="collection-name-input"
						bind:value={name}
						placeholder={collection_name_placeholder()}
						required
						aria-label={collection_name()}
						data-testid="collection-name-input"
					/>
				</div>

				{#if name}
					<div class="space-y-1 mt-6">
						<div class="flex items-center gap-2">
							<span class="text-sm font-medium text-(--admin-text-muted)">
								{collection_form_db_name()}
							</span>
							<SystemTooltip title={builder_tip_def_dbname()}>
								<HelpIcon ariaLabel={builder_help_dbname()} />
							</SystemTooltip>
						</div>
						<Input
							type="text"
							value={dbNameValue}
							oninput={handleDbNameInput}
							onblur={handleDbNameBlur}
							class="font-mono text-sm font-bold text-tertiary-600 dark:text-primary-500"
							aria-label={collection_form_db_name_aria()}
						/>
						<p class="text-[11px] text-(--admin-text-muted)">
							{collection_form_db_name_hint()}
						</p>
					</div>
				{/if}
			</div>
		</AdminCard>

		<!-- Right: Icon & Description -->
		<AdminCard class="p-6">
			<div class="flex items-center justify-between mb-4">
				<h3 class="text-base font-semibold text-(--admin-text-body) flex items-center gap-2">
					<iconify-icon
						icon="mdi:palette-outline"
						width="18"
						class="text-tertiary-500"
					></iconify-icon>
					{collection_form_visual()}
				</h3>
				<SystemTooltip title={builder_tip_def_visual()}>
					<HelpIcon ariaLabel={builder_help_visual()} />
				</SystemTooltip>
			</div>

			<div class="space-y-5">
				<div class="space-y-2">
					<div class="flex items-center gap-1.5">
						<span class="text-sm font-medium leading-none text-(--admin-text-muted)">
							{collectionname_labelicon()}
						</span>
						<SystemTooltip title={builder_tip_def_icon()}>
							<HelpIcon ariaLabel={builder_help_icon()} />
						</SystemTooltip>
					</div>
					<IconifyIconsPicker
						bind:iconselected={selectedIcon}
						icon={selectedIcon}
						bind:searchQuery
					/>
				</div>

				<div class="space-y-2">
					<div class="flex items-center gap-1.5">
						<label
							for="description"
							class="text-sm font-medium leading-none text-(--admin-text-muted)"
						>
							{collectionname_description()}
						</label>
						<SystemTooltip title={builder_tip_def_description()}>
							<HelpIcon ariaLabel={builder_help_description()} />
						</SystemTooltip>
					</div>
					<textarea
						id="description"
						aria-label={collectionname_description()}
						bind:value={description}
						placeholder={collection_description_placeholder()}
						title={collectionname_description()}
						class="w-full min-h-32 resize-none rounded border border-(--admin-border-default) bg-(--admin-bg-input) p-3 text-sm text-(--admin-text-body) placeholder:text-(--admin-text-muted) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tertiary-500 dark:focus-visible:ring-primary-500"
					></textarea>
				</div>
			</div>
		</AdminCard>

		<!-- Bottom: Revisions -->
		<AdminCard class="p-6 md:col-span-2">
			<div class="mb-4 flex items-center justify-between">
				<h3 class="flex items-center gap-2 text-base font-semibold text-(--admin-text-body)">
					<iconify-icon icon="mdi:history" width="18" class="text-tertiary-500"></iconify-icon>
					{collection_form_revisions()}
				</h3>
				<SystemTooltip title={builder_tip_def_revisions()}>
					<HelpIcon ariaLabel={builder_help_revisions()} />
				</SystemTooltip>
			</div>

			<div class="space-y-4">
				<Toggle
					bind:value={revisionEnabled}
					label={collection_form_revisions()}
					description={collection_form_revisions_help()}
					data-testid="collection-revision-toggle"
				/>

				{#if revisionEnabled}
					<div class="max-w-xs space-y-2">
						<label
							for="collection-revision-limit"
							class="text-sm font-medium leading-none text-(--admin-text-muted)"
						>
							{collection_form_revisions_limit()}
						</label>
						<Input
							id="collection-revision-limit"
							type="number"
							min={MIN_REVISION_LIMIT}
							max={MAX_REVISION_LIMIT}
							step={1}
							bind:value={revisionLimit}
							onblur={handleRevisionLimitBlur}
							aria-label={collection_form_revisions_limit()}
							data-testid="collection-revision-limit"
						/>
						<p class="text-[11px] text-(--admin-text-muted)">
							{collection_form_revisions_limit_help()}
						</p>
					</div>
				{/if}
			</div>
		</AdminCard>

		<!-- Bottom: Organization & Tags -->
		<AdminCard class="p-6 md:col-span-2">
			<div class="flex items-center justify-between mb-4">
				<h3 class="text-base font-semibold text-(--admin-text-body) flex items-center gap-2">
					<iconify-icon
						icon="mdi:tag-multiple-outline"
						width="18"
						class="text-tertiary-500"
					></iconify-icon>
					{collection_form_org_tags()}
				</h3>
				<SystemTooltip title={builder_tip_def_tags()}>
					<HelpIcon ariaLabel={builder_help_org_tags()} />
				</SystemTooltip>
			</div>

			<div class="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
				<!-- Tags Manager -->
				<div class="space-y-3">
					<div class="flex items-center justify-between">
						<div class="flex items-center gap-1.5">
							<label
								for="collection-tags-input"
								class="text-sm font-medium leading-none text-(--admin-text-muted) dark:text-surface-50"
							>
								{collection_tags_label()}
							</label>
							<SystemTooltip title={builder_tip_def_tags_input()}>
								<HelpIcon ariaLabel={builder_help_collection_tags()} />
							</SystemTooltip>
						</div>
						<span class="text-[11px] text-(--admin-text-muted)">
							{collection_tags_comma_hint()}
						</span>
					</div>

					<Input
						id="collection-tags-input"
						bind:value={tagsInput}
						placeholder={collection_tags_placeholder()}
						onblur={handleTagsBlur}
						onkeydown={(e) => {
							if (e.key === 'Enter') {
								e.preventDefault();
								handleTagsBlur();
							}
						}}
						aria-label={collection_tags_aria()}
					/>

					{#if currentTags.length > 0}
						<div class="flex flex-wrap gap-1.5 pt-1">
							{#each currentTags as tag (tag)}
								{const color = $derived(getTagColor(tag))}
								<span
									class="inline-flex items-center gap-1 py-0.5 ps-2.5 pe-1 text-xs font-semibold rounded-full {color.bg} {color.text} border {color.border}"
								>
									{tag}
									<!-- 24px round target (WCAG 2.2 AA minimum); inherits the pill colour -->
									<Button
										variant="transparent"
										size="sm"
										type="button"
										onclick={() => removeTag(tag)}
										class="size-6! min-w-0! rounded-full! p-0! opacity-70 transition-colors hover:bg-error-500/10 hover:text-error-500 hover:opacity-100"
										aria-label={collection_tags_remove_aria({ tag })}
									>
										<iconify-icon icon="mdi:close" width="14" aria-hidden="true"></iconify-icon>
									</Button>
								</span>
							{/each}
						</div>
					{/if}

					{#if suggestedTags.length > 0}
						<div class="pt-2">
							<div class="flex items-center gap-1.5 mb-1.5">
								<span
									class="text-[11px] font-bold uppercase tracking-wider text-(--admin-text-muted) block"
								>
									{collection_tags_suggested()}
								</span>
								<SystemTooltip title={builder_tip_def_suggested_tags()}>
									<HelpIcon ariaLabel={builder_help_suggested_tags()} />
								</SystemTooltip>
							</div>
							<div class="flex flex-wrap gap-1">
								{#each suggestedTags as stag (stag)}
									<Button
										variant="outline"
										size="sm"
										type="button"
										onclick={() => addSuggestedTag(stag)}
										class="text-xs px-2 py-0.5 rounded"
										aria-label={collection_tags_suggested_add_aria({ tag: stag })}
									>
										+ {stag}
									</Button>
								{/each}
							</div>
						</div>
					{/if}
				</div>

				<!-- Favorite Quick Access -->
				<AdminCard class="p-4 space-y-3">
					<div class="flex items-center justify-between">
						<div class="flex items-center gap-2">
							<iconify-icon
								icon={isFavorite ? 'bi:star-fill' : 'bi:star'}
								width="22"
								class={isFavorite ? 'text-warning-500' : 'text-(--admin-text-muted)'}
							></iconify-icon>
							<div>
								<div class="flex items-center gap-1.5">
									<h4 class="text-sm font-semibold text-(--admin-text-body)">
										{collection_favorite_heading()}
									</h4>
									<SystemTooltip title={builder_tip_def_favorite()}>
										<HelpIcon ariaLabel={builder_help_favorite()} />
									</SystemTooltip>
								</div>
								<p class="text-xs text-(--admin-text-muted)">
									{collection_favorite_hint()}
								</p>
							</div>
						</div>

						<Button
							variant={isFavorite ? 'warning' : 'outline'}
							size="sm"
							type="button"
							onclick={toggleFavorite}
							class="flex items-center gap-1.5 rounded-full"
							aria-label={
								isFavorite ? collection_favorite_favorited_aria() : collection_favorite_add_aria()
							}
						>
							<iconify-icon
								icon={isFavorite ? 'bi:star-fill' : 'bi:star'}
								width="14"
							></iconify-icon>
							<span>{isFavorite ? 'Favorited' : 'Add to Favorites'}</span>
						</Button>
					</div>
				</AdminCard>
			</div>
		</AdminCard>
	</div>
</div>
