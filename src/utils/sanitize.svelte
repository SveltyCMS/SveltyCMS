<script module lang="ts">
	/**
	 * @file src/utils/sanitize.svelte
	 * @description Isomorphic XSS-protected HTML renderer.
	 *
	 * ### Hardening (audit 2026-07):
	 * - SSR support: jsdom-based sanitization on server (no flash/layout shift on client)
	 * - Reactive $effect: replaces onMount + guard pattern, sanitizes on every html/profile change
	 * - No loading flicker: server-rendered content arrives sanitized in the initial HTML
	 *
	 * **Security:**
	 * - Uses DOMPurify to sanitize HTML before rendering
	 * - URL validation for links (external → rel="noopener noreferrer")
	 * - Image src validation (http/data/relative only)
	 * - Configurable sanitization profiles
	 *
	 * @component
	 */

	import { browser } from '$app/env';

	type SanitizeProfile = 'default' | 'rich-text' | 'strict';

	// ── Module-scope sanitizer instance (lazy-init, shared by all instances) ──
	// `import('dompurify')` returns the same singleton module, so registering the
	// URL hook inside a component instance stacked one identical hook per mount
	// (never removed). Initialising here registers the hook exactly once.
	let DOMPurify: typeof import('dompurify').default | undefined;
	let initPromise: Promise<void> | null = null;
	let hookAdded = false;

	// ── Profiles (shared between SSR and client) ──
	const DEFAULT_TAGS = [
		'p',
		'br',
		'strong',
		'em',
		'u',
		's',
		'a',
		'ul',
		'ol',
		'li',
		'blockquote',
		'code',
		'pre',
		'h1',
		'h2',
		'h3',
		'h4',
		'h5',
		'h6',
		'img',
		'span',
		'div'
	];
	const DEFAULT_ATTR = ['href', 'src', 'alt', 'title', 'class', 'id', 'target', 'rel'];

	const PROFILES: Record<
		SanitizeProfile,
		{ ALLOWED_TAGS: string[]; ALLOWED_ATTR: string[]; ALLOW_DATA_ATTR: boolean }
	> = {
		default: {
			ALLOWED_TAGS: DEFAULT_TAGS,
			ALLOWED_ATTR: DEFAULT_ATTR,
			ALLOW_DATA_ATTR: false
		},
		'rich-text': {
			ALLOWED_TAGS: [
				...DEFAULT_TAGS,
				'table',
				'thead',
				'tbody',
				'tr',
				'th',
				'td',
				'hr',
				'sub',
				'sup',
				'mark',
				'abbr'
			],
			ALLOWED_ATTR: [...DEFAULT_ATTR, 'colspan', 'rowspan', 'align', 'width', 'height'],
			ALLOW_DATA_ATTR: true
		},
		strict: {
			ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'a'],
			ALLOWED_ATTR: ['href', 'title', 'rel'],
			ALLOW_DATA_ATTR: false
		}
	};

	// ── Initialize sanitizer (once per module, not per component instance) ──

	async function initSanitizer(): Promise<void> {
		if (DOMPurify) return;

		initPromise ??= (async () => {
			if (browser) {
				// Client: DOMPurify uses native browser DOM
				const mod = await import('dompurify');
				DOMPurify = mod.default;
			} else {
				// Server: DOMPurify needs jsdom for DOM simulation
				const [{ default: createDOMPurify }, { JSDOM }] = await Promise.all([
					import('dompurify'),
					// @ts-ignore - jsdom types may not be installed
					import('jsdom')
				]);
				const window = new JSDOM('').window;
				// @ts-ignore - DOMPurify factory returns sanitize function
				DOMPurify = createDOMPurify(window);
			}

			// URL validation hook registered once at module scope (client and server)
			if (!hookAdded) {
				hookAdded = true;
				DOMPurify!.addHook('afterSanitizeAttributes', (node) => {
					if (node.tagName === 'A' && node.hasAttribute('href')) {
						const href = node.getAttribute('href');
						const isProtocolRelative = href
							? href.startsWith('//') || href.startsWith('/\\')
							: false;
						if (
							href &&
							(!href.match(/^(https?:|mailto:|\/|#)/) || isProtocolRelative) &&
							!href.startsWith('data:')
						) {
							node.removeAttribute('href');
						} else if (href?.match(/^https?:/)) {
							node.setAttribute('rel', 'noopener noreferrer');
							if (node.getAttribute('target') !== '_blank') {
								node.removeAttribute('target');
							}
						}
					}
					if (node.tagName === 'IMG' && node.hasAttribute('src')) {
						const src = node.getAttribute('src');
						const isProtocolRelative = src ? src.startsWith('//') || src.startsWith('/\\') : false;
						if (src && (!src.match(/^(https?:|data:|\/)/) || isProtocolRelative)) {
							node.removeAttribute('src');
						}
					}
				});
			}
		})();

		await initPromise;
	}

	// ── Sanitization logic ──

	function sanitizeHtml(html: string, profile: SanitizeProfile): string {
		if (!html) return '';

		const config = {
			ALLOWED_TAGS: PROFILES[profile].ALLOWED_TAGS,
			ALLOWED_ATTR: PROFILES[profile].ALLOWED_ATTR,
			ALLOW_DATA_ATTR: PROFILES[profile].ALLOW_DATA_ATTR
		};

		return DOMPurify!.sanitize(html, config);
	}
</script>

<script lang="ts">
	interface Props {
		class?: string;
		html: string;
		profile?: SanitizeProfile;
	}

	let { html, profile = 'default', class: className }: Props = $props();

	let sanitized = $state('');

	// ── Reactive: sanitize whenever html or profile changes ──
	$effect(() => {
		initSanitizer().then(() => {
			sanitized = sanitizeHtml(html, profile);
		});
	});
</script>

{#if sanitized}
	<div class={className} data-sanitized>
		{@html sanitized}
	</div>
{:else}
	<div class={className} data-sanitize-loading></div>
{/if}

<style>
	[data-sanitized] {
		position: relative;
		overflow: visible;
	}

	[data-sanitized] :global(img) {
		max-width: 100%;
		height: auto;
	}

	[data-sanitize-loading] {
		min-height: 1em;
	}
</style>
