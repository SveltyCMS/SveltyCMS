<!--
@file src/components/site/site-footer.svelte
@component Site starter footer.
-->

<script lang="ts">
	interface Props {
		siteName: string;
	}

	let { siteName }: Props = $props();
</script>

<footer class="mt-auto border-t border-(--admin-border-default) bg-(--admin-bg-card)">
	<div class="mx-auto max-w-6xl px-4 py-8 text-center text-sm text-(--admin-text-muted) sm:px-6">
		<p>
			{siteName} — powered by
			<a
				href="https://sveltycms.com"
				class="text-tertiary-600 hover:underline dark:text-primary-400"
			>
				SveltyCMS
			</a>
		</p>
		<p class="mt-1 text-xs">Optional SvelteKit site starter · headless-ready</p>
	</div>
</footer>
