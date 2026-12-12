<!--
  @file src/plugins/analytics/ui/analytics-loader.svelte
  @component
  **Consent-gated analytics loader.**
  Renders no markup. After the Cookie Consent Manager records analytics
  consent, it injects exactly one provider script (GA4 or Plausible) with a
  SvelteKit CSP nonce. Before consent it performs no script injection, no
  cookie write, and no network request.

  @props provider, measurementId, domain, consent

  ### Features:
  - Zero output until `responded && analytics` consent
  - GA4 / Plausible identifier validation (invalid config loads nothing)
  - Nonce-aware injection with no inline `onload`/`onclick` attributes
  - Removes the script, the GA globals and the GA cookies if consent is withdrawn
-->
<script lang="ts">
	import { page } from '$app/state';
	import { consentStore } from '../../cookie-consent/consent-store.svelte';
	import {
		bootstrapGa4,
		injectAnalyticsScript,
		isConsentGranted,
		resolveAnalyticsScript,
		teardownAnalytics,
		type AnalyticsProvider
	} from '../loader';

	interface Props {
		provider?: AnalyticsProvider;
		measurementId?: string;
		domain?: string;
		/** Test/override seam — when omitted the cookie-consent store is read. */
		consent?: boolean;
	}

	let { provider = 'ga4', measurementId = '', domain = '', consent }: Props = $props();

	const granted = $derived(
		consent ??
			isConsentGranted({
				responded: consentStore.responded,
				analytics: consentStore.analytics
			})
	);

	const spec = $derived(resolveAnalyticsScript({ provider, measurementId, domain }));

	let script: HTMLScriptElement | null = null;

	$effect(() => {
		if (!granted || !spec) {
			return () => {
				script?.remove();
				script = null;
				// Consent was withdrawn or the config became invalid: also drop the
				// GA globals and the cookies the script already wrote.
				teardownAnalytics(window);
			};
		}

		if (script) return;

		if (spec.provider === 'ga4' && spec.measurementId) {
			bootstrapGa4(window, spec.measurementId);
		}

		const nonce =
			(page.data as unknown as { cspNonce?: string }).cspNonce ??
			document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce ??
			undefined;

		script = injectAnalyticsScript(document, spec, nonce);

		return () => {
			script?.remove();
			script = null;
			teardownAnalytics(window);
		};
	});
</script>
