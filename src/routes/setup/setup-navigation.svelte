<!--
@file src/routes/setup/SetupNavigation.svelte
@component **Footer navigation component for the main content card**

Features:
- Previous button
- Next button
- Complete button
- Step indicator
- Loading state
- Error state

-->
<script lang="ts">
	import Button from '@components/ui/button.svelte';
	// Components
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';

	// Paraglide Messages
	import {
		button_complete,
		button_next,
		button_previous,
		setup_progress_step_of
	} from '@src/paraglide/messages';

	const {
		currentStep,
		totalSteps,
		canProceed,
		isLoading,
		isSeeding = false,
		seedingProgress = 0,
		blockedReason = null,
		onprev = () => {},
		onnext = () => {},
		oncomplete = () => {}
	} = $props();

	// Stable, SSR/hydration-safe id linking the progressbar to its visible label.
	const seedingId = $props.id();
	const seedingLabelId = `${seedingId}-seeding-label`;
</script>

<div class="flex flex-col dark:text-(--admin-text-body)">
	{#if isSeeding}
		<div class="bg-(--admin-bg-chip) h-1.5 w-full overflow-hidden">
			<div
				class="bg-tertiary-500 h-full transition-all duration-500 ease-out dark:bg-primary-500"
				style="width: {seedingProgress}%"
				role="progressbar"
				aria-labelledby={seedingLabelId}
				aria-valuenow={seedingProgress}
				aria-valuemin="0"
				aria-valuemax="100"
			></div>
		</div>
		<div
			class="flex items-center justify-between px-4 pt-2 text-[10px] font-medium uppercase tracking-wider text-(--admin-text-muted) sm:px-8"
		>
			<span id={seedingLabelId}>Database Seeding Progress</span>
			<span>{seedingProgress}%</span>
		</div>
	{/if}

	<div class="flex shrink-0 items-center justify-between p-2">
		<!-- Previous Button -->
		<div class="flex-1">
			{#if currentStep > 0}
				<SystemTooltip title={button_previous()} positioning={{ placement: 'top', gutter: 8 }}>
					<Button
						variant="tertiary"
						onclick={() => onprev()}
						aria-label={button_previous?.() || 'Go to previous step'}
						class="flex items-center gap-2"
					>
						<iconify-icon
							icon="mdi:arrow-left"
							width="18"
							height="18"
							class="inline-flex shrink-0 rtl:-scale-x-100"
							aria-hidden="true"
						></iconify-icon>
						<span class="inline">{button_previous()}</span>
					</Button>
				</SystemTooltip>
			{/if}
		</div>

		<!-- Step Indicator -->
		<div class="shrink-0 text-center text-sm font-medium">
			<span class="sm:hidden">{currentStep + 1} / {totalSteps}</span>
			<span class="hidden sm:inline">
				{setup_progress_step_of({
					current: String(currentStep + 1),
					total: String(totalSteps)
				})}
			</span>
		</div>

		<!-- Next/Complete Button -->
		<div class="flex flex-1 justify-end">
			{#if currentStep < totalSteps - 1}
				<SystemTooltip title={button_next()} positioning={{ placement: 'top', gutter: 8 }}>
					<Button
						variant="primary"
						onclick={() => onnext()}
						disabled={!canProceed || isLoading}
						aria-disabled={!canProceed || isLoading}
						aria-label={button_next?.() || 'Go to next step'}
						class="transition-all flex items-center gap-2 {!canProceed && !isLoading
							? 'opacity-60'
							: ''}"
					>
						{#if isLoading && currentStep === 0}
							<div
								class="h-4 w-4 animate-spin rounded-full border-2 border-t-2 border-transparent border-t-white"
								role="status"
							></div>
							{#if canProceed}
								<span class="inline">Seeding...</span>
							{:else}
								<span class="inline">Connecting...</span>
							{/if}
						{:else}
							<span class="inline">{button_next()}</span>
							<iconify-icon
								icon="mdi:arrow-right"
								width="18"
								height="18"
								class="inline-flex shrink-0 rtl:-scale-x-100"
								aria-hidden="true"
							></iconify-icon>
						{/if}
					</Button>
				</SystemTooltip>
			{:else if currentStep === totalSteps - 1}
				<SystemTooltip
					title={button_complete?.() || 'Complete'}
					positioning={{ placement: 'top', gutter: 8 }}
				>
					<Button
						variant="primary"
						onclick={() => oncomplete()}
						disabled={isLoading}
						aria-disabled={isLoading}
						aria-label={button_complete?.() || 'Complete setup'}
						class="transition-all flex items-center gap-2 {isLoading ? 'opacity-60' : ''}"
					>
						{#if isLoading}
							<div
								class="h-4 w-4 animate-spin rounded-full border-2 border-t-2 border-transparent border-t-white"
								role="status"
							></div>
							<span class="inline">Completing...</span>
						{:else}
							<span class="inline">{button_complete?.() || 'Complete'}</span>
							<iconify-icon
								icon="mdi:check-bold"
								width="18"
								height="18"
								class="inline-flex shrink-0"
								aria-hidden="true"
							></iconify-icon>
						{/if}
					</Button>
				</SystemTooltip>
			{/if}
		</div>
	</div>

	{#if !canProceed && !isLoading && blockedReason}
		<p
			class="px-4 pb-2 text-xs text-(--admin-text-muted) sm:px-8"
			role="status"
			data-testid="setup-blocked-reason"
		>
			{blockedReason}
		</p>
	{/if}
</div>
