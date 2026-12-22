<!--
@file src/routes/setup/PresetSelector.svelte
@component
Horizontal snap-scroll preset carousel for selecting project blueprints.
Default value is 'blank' — headless-first with no pre-seeded collections.
-->
<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import Badge from '@components/ui/badge.svelte';
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import type { PresetMeta } from '@src/services/setup/preset-meta';

	let {
		presets,
		selected = $bindable('blank')
	}: {
		presets: PresetMeta[];
		selected: string | null;
	} = $props();

	let scrollEl = $state<HTMLDivElement | null>(null);
	let canScrollLeft = $state(false);
	let canScrollRight = $state(true);

	// Mouse Drag Scroll State
	let isDragging = $state(false);
	let startX = $state(0);
	let scrollLeft = $state(0);
	let dragMoved = $state(false); // Used to differentiate between click and drag

	function updateScrollState() {
		if (!scrollEl) {
			return;
		}
		canScrollLeft = scrollEl.scrollLeft > 8;
		canScrollRight = scrollEl.scrollLeft < scrollEl.scrollWidth - scrollEl.clientWidth - 8;
	}

	function handleMouseDown(e: MouseEvent) {
		if (!scrollEl) return;
		isDragging = true;
		startX = e.pageX - scrollEl.offsetLeft;
		scrollLeft = scrollEl.scrollLeft;
		dragMoved = false;
	}

	function handleMouseMove(e: MouseEvent) {
		if (!isDragging || !scrollEl) return;
		e.preventDefault();
		const x = e.pageX - scrollEl.offsetLeft;
		const walk = (x - startX) * 1.5; // Scroll speed multiplier
		if (Math.abs(walk) > 5) dragMoved = true;
		scrollEl.scrollLeft = scrollLeft - walk;
	}

	function handleMouseUp() {
		isDragging = false;
	}

	function scrollBy(dir: -1 | 1) {
		scrollEl?.scrollBy({ left: dir * 300, behavior: 'smooth' });
	}

	function select(id: string | null) {
		// Prevent selection if we were just dragging
		if (dragMoved) return;
		selected = id;
	}

	// Update active index based on scroll position for dots
	let visibleIndex = $state(0);

	// Setup intersection observer when the component mounts
	$effect(() => {
		if (!scrollEl) return;

		const observer = new IntersectionObserver(
			(entries) => {
				// Find the fully/mostly visible entry
				entries.forEach((entry) => {
					if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
						// Figure out the index of this element
						const target = entry.target as HTMLElement;
						const index = Array.from(scrollEl?.children || []).indexOf(target);
						if (index !== -1) {
							visibleIndex = index;
						}
					}
				});
			},
			{
				root: scrollEl,
				threshold: 0.5 // Trigger when a card is at least 50% visible
			}
		);

		// Observe all preset cards
		Array.from(scrollEl.children).forEach((child) => observer.observe(child));

		return () => {
			observer.disconnect();
		};
	});
</script>

<section class="flex flex-col gap-3 overflow-hidden w-full">
	<div class="flex items-center justify-between mb-1">
		<div class="flex gap-2.5 items-center">
			<iconify-icon
				icon="mdi:package-variant-closed"
				width="22"
				class="text-tertiary-500 dark:text-primary-500"
			></iconify-icon>
			<h3 class="text-[1.05rem] font-semibold text-(--admin-text-body)">Project Blueprint</h3>
			<SystemTooltip
				title="Select a starting template for your CMS. This will pre-configure collections, roles, and settings."
			>
				<HelpIcon ariaLabel="Help: Project Blueprint" />
			</SystemTooltip>
		</div>

		<div class="flex gap-1.5">
			<Button
				variant="ghost"
				type="button"
				onclick={() => scrollBy(-1)}
				aria-label="Scroll start"
				disabled={!canScrollLeft}
				rounded
				class="p-0! min-w-0! size-8! preset-filled-surface-500 disabled:hidden"
			>
				<iconify-icon icon="mdi:chevron-left" width="20" class="rtl:-scale-x-100"></iconify-icon>
			</Button>
			<Button
				variant="ghost"
				type="button"
				onclick={() => scrollBy(1)}
				aria-label="Scroll end"
				disabled={!canScrollRight}
				rounded
				class="p-0! min-w-0! size-8! preset-filled-surface-500 disabled:hidden"
			>
				<iconify-icon icon="mdi:chevron-right" width="20" class="rtl:-scale-x-100"></iconify-icon>
			</Button>
		</div>
	</div>

	<!-- Scroll track -->
	<div class="relative min-w-0">
		<div
			class="absolute top-0 bottom-3.5 z-2 w-14 pointer-events-none opacity-0 transition-opacity duration-250 inset-s-0 bg-linear-to-r from-(--admin-bg-card) via-(--admin-bg-card)/30 to-transparent {canScrollLeft
				? 'opacity-100'
				: ''}"
		></div>
		<div
			class="flex gap-2 overflow-x-auto snap-x snap-mandatory pb-1.5 pt-1.5 px-1 w-full cursor-grab select-none transition-[scroll-snap-type] duration-300 [&::-webkit-scrollbar]:hidden {isDragging
				? 'cursor-grabbing! snap-none! scroll-auto!'
				: ''}"
			bind:this={scrollEl}
			onscroll={updateScrollState}
			onmousedown={handleMouseDown}
			onmousemove={handleMouseMove}
			onmouseup={handleMouseUp}
			onmouseleave={handleMouseUp}
			role="listbox"
			tabindex="0"
			aria-label="Select a project blueprint"
		>
			<!-- ── Preset cards ── -->
			{#each presets as preset (preset.id)}
				<!-- The accessible name carries the full description: the visible copy is
				     clamped to three lines with no other way to read the rest (SV-037). -->
				<Button
					type="button"
					variant="transparent"
					role="option"
					aria-selected={selected === preset.id}
					aria-label={
						preset.recommended
							? `${preset.title} (Recommended). ${preset.description}`
							: `${preset.title}. ${preset.description}`
					}
					class="relative flex flex-col flex-none w-70 p-4! h-auto! items-stretch! justify-start! font-normal! overflow-hidden text-start cursor-pointer snap-start dark:backdrop-blur-md border rounded shadow-[0_1px_3px_rgba(0,0,0,0.05)] dark:shadow-none transition-all duration-250! hover:-translate-y-1 hover:shadow-[0_10px_20px_-10px_rgba(0,0,0,0.05)] dark:hover:shadow-[0_10px_30px_-10px_rgba(0,0,0,0.5)] {selected ===
					preset.id
						? /* Active-wash selection: the old `bg-tertiary-500` + `text-white` card failed
						     contrast in both modes (SV-037/SV-023). */
							'bg-primary-500/20! border-primary-500 dark:border-primary-500! shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-primary-500)_25%,transparent)]! -translate-y-1!'
						: 'border-(--admin-border-default) bg-(--admin-bg-card)! hover:border-primary-500'}"
					onclick={() => select(preset.id)}
				>
					<div class="mt-2 flex items-center gap-2">
						<iconify-icon
							icon={preset.icon}
							width="22"
							class={
								selected === preset.id
									? 'text-primary-600 dark:text-primary-400'
									: 'text-tertiary-500 dark:text-primary-500'
							}
						></iconify-icon>
						<span class="flex-1 font-bold text-[0.88rem] leading-[1.2] text-(--admin-text-body)">
							{preset.title}
						</span>

						{#if preset.recommended}
							<Badge variant="primary" size="sm" class="absolute top-1 inset-e-1 shrink-0">
								Recommended
							</Badge>
						{:else if preset.complexity}
							<Badge
								variant={
									preset.complexity === 'simple'
										? 'tertiary'
										: preset.complexity === 'moderate'
											? 'warning'
											: 'error'
								}
								preset="tonal"
								size="sm"
								class="absolute top-1 inset-e-1 shrink-0"
							>
								{preset.complexity}
							</Badge>
						{/if}
					</div>

					<div
						class="line-clamp-3 text-xs leading-relaxed text-(--admin-text-muted)"
						title={preset.description}
					>
						{preset.description}
					</div>

					<div class="flex flex-wrap gap-1 mt-auto">
						<!-- Selecting the card reveals every feature, so the clamped copy and the
						     `+N` chip are no longer dead ends (SV-037). -->
						{#each selected === preset.id ? preset.features : preset.features.slice(0, 2) as f (f)}
							<Badge variant="surface" size="sm">
								{f}
							</Badge>
						{/each}
						{#if selected !== preset.id && preset.features.length > 2}
							<Badge variant="surface" size="sm" title={preset.features.slice(2).join(', ')}>
								+{preset.features.length - 2}
							</Badge>
						{/if}
					</div>

					{#if selected === preset.id}
						<iconify-icon
							icon="mdi:check-circle"
							width="24"
							class="absolute inset-e-1 bottom-2 text-primary-600 dark:text-primary-400"
						></iconify-icon>
					{/if}
				</Button>
			{/each}
		</div>
		<div
			class="absolute top-0 bottom-3.5 z-2 w-14 pointer-events-none opacity-0 transition-opacity duration-250 inset-e-0 bg-linear-to-l from-(--admin-bg-card) via-(--admin-bg-card)/30 to-transparent {canScrollRight
				? 'opacity-100'
				: ''}"
		></div>
	</div>

	<!-- Dot indicators -->
	<div
		class="flex gap-1.5 justify-center py-0.5"
		role="group"
		aria-label="Blueprint carousel position"
	>
		{#each presets as preset, i (preset.id)}
			<Button
				type="button"
				variant="transparent"
				class="h-1.5! w-1.5! min-w-0! rounded-full! border-none p-0! bg-(--admin-border-default)! transition-all duration-250! {visibleIndex ===
				i
					? 'w-4.5! rounded-sm! bg-tertiary-500! dark:bg-primary-500! '
					: ''}"
				aria-label={`Select preset ${preset.title || i + 1}`}
				aria-current={visibleIndex === i ? 'true' : undefined}
				onclick={() => {
					select(preset.id);
					scrollEl?.scrollTo({ left: i * 288, behavior: 'smooth' });
				}}
			></Button>
		{/each}
	</div>

	<p class="mb-1 text-[0.71rem] italic text-center text-(--admin-text-body)">
		{#if selected === 'blank'}
			"Blank Project" selected — start with a clean slate. No collections will be added
			automatically.
		{:else if selected === 'website'}
			"Website Starter" selected — SvelteKit frontend, Svedit page design, and a published homepage
			will be ready after setup.
		{:else if selected}
			"{presets.find((p: PresetMeta) => p.id === selected)?.title ?? selected}" selected —
			collections added automatically after setup.
		{:else}
			No preset — configure collections manually after setup.
		{/if}
	</p>
</section>
