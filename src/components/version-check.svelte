<!--
@file src/components/version-check.svelte
@component **VersionCheck**

Compares the running version (`publicEnv.PKG_VERSION`) against the latest GitHub
release reported by `GET /api/system/version/check` and links to the releases page.

Every presentation value (colour, icon, message, severity) is derived from a single
state object — no parallel `$state` variables, no shadow copies — and the release is
refreshed by one mechanism: the hourly interval below, which skips ticks in a hidden
tab and re-checks once when the tab becomes visible.

@props
- `transparent` (boolean): Renders the minimal semi-transparent overlay (default: false; forced on /login)
- `compact` (boolean): Shows just the version number (default: false)
- `onStatusChange` (function): Receives the resolved status object after every check
- `children` (Snippet): Headless mode (`{#snippet children(status)}`)

### Features
	- Single state object + severity-keyed presentation
	- Status is carried by the badge **background** (primary = up to date, warning = update /
	  GitHub error, error = unreachable, surface = checking / unavailable) — no status dot
	- Accessible ARIA status label + polite live region; reduced-motion safe
	- /setup mounts the badge before a session exists and the update check is authenticated
	  by design (401 pre-auth), so it presents the installed version in the primary colour
	  without fetching instead of a grey “check unavailable” state that describes the check
	  rather than the version; /login renders a fixed neutral pill that never repaints
-->

<script lang="ts">
	import Badge from '@components/ui/badge.svelte';
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import { logger } from '@utils/logger';
	import { onDestroy, onMount } from 'svelte';
	import { browser } from '$app/env';
	import { page } from '$app/state';
	import SystemTooltip from './system/system-tooltip.svelte';

	/** Payload of GET /api/system/version/check — see handlers/system.ts. */
	interface UpdateCheckData {
		currentVersion: string;
		latestVersion: string | null;
		updateAvailable: boolean;
		checkedAt: string;
		error?: string;
	}

	interface VersionApiResponse {
		success: boolean;
		data?: UpdateCheckData;
		message?: string;
	}

	type BadgeKind = 'primary' | 'success' | 'warning' | 'error' | 'surface';
	type BadgeVariant = 'filled' | 'tonal' | 'outlined' | 'ghost';
	type Severity = 'critical' | 'warning' | 'info' | 'success' | 'unknown';

	/** Status object handed to `onStatusChange` and the headless `children` snippet. */
	interface VersionStatus {
		badgeColor: string;
		badgeVariant: BadgeVariant;
		error: string | null;
		githubVersion: string;
		isLoading: boolean;
		lastChecked: number | null;
		pkg: string;
		statusIcon: string;
		statusSeverity: Severity;
		versionStatusMessage: string;
	}

	interface VersionProps {
		children?: import('svelte').Snippet<[VersionStatus]>;
		compact?: boolean;
		onStatusChange?: (status: VersionStatus) => void;
		transparent?: boolean;
	}

	const { transparent = false, compact = false, onStatusChange, children }: VersionProps = $props();

	const GITHUB_RELEASES_URL = 'https://github.com/SveltyCMS/SveltyCMS/releases';
	const CHECK_ENDPOINT = '/api/system/version/check';
	const FETCH_TIMEOUT_MS = 10_000;
	/**
	 * Single refresh mechanism: the installed version only changes on redeploy, but the
	 * latest release can — and the next tick also retries a failed check. The former
	 * 2s/4s/8s retry loop was redundant, and it skipped the initial check entirely
	 * because its guard read the still-loading state.
	 */
	const CHECK_INTERVAL_MS = 1000 * 60 * 60;

	/** What the check resolved to; `loading` until the first response arrives. */
	type CheckOutcome =
		| 'loading'
		| 'current'
		| 'update'
		| 'remote-error'
		| 'unreachable'
		| 'unavailable';

	interface CheckState {
		error: string | null;
		lastChecked: number | null;
		latestVersion: string | null;
		outcome: CheckOutcome;
		/** `currentVersion` as reported by the API (null when nothing answered). */
		remoteVersion: string | null;
	}

	/** Icon, message and severity per outcome — the only per-outcome presentation data. */
	const PRESENTATION: Record<CheckOutcome, { icon: string; message: string; severity: Severity }> =
		{
			loading: { icon: 'mdi:loading', message: 'Checking for updates...', severity: 'unknown' },
			current: { icon: 'mdi:check-circle', message: 'You are up to date', severity: 'success' },
			update: { icon: 'mdi:information', message: 'Update available', severity: 'warning' },
			'remote-error': {
				icon: 'mdi:wifi-off',
				message: 'Could not check for updates',
				severity: 'warning'
			},
			unreachable: {
				icon: 'mdi:alert-octagon',
				message: 'Update check failed',
				severity: 'critical'
			},
			unavailable: {
				icon: 'mdi:shield-off',
				message: 'Version check unavailable',
				severity: 'info'
			}
		};

	/** Badge variant per severity — the badge **background** is the status signal (no dot). */
	const SEVERITY_STYLES: Record<Severity, { badge: BadgeKind }> = {
		success: { badge: 'primary' },
		warning: { badge: 'warning' },
		critical: { badge: 'error' },
		info: { badge: 'surface' },
		unknown: { badge: 'surface' }
	};

	/** Informational fill for `VersionStatus.badgeColor`; the rendered badge uses `variant`. */
	const SEVERITY_FILL: Record<Severity, string> = {
		success: 'bg-primary-500 text-surface-950',
		warning: 'bg-warning-500 text-surface-950',
		critical: 'bg-surface-500 text-white',
		info: 'bg-surface-500 text-white',
		unknown: 'bg-surface-500 text-white'
	};

	let state = $state<CheckState>({
		error: null,
		lastChecked: null,
		latestVersion: null,
		outcome: 'loading',
		remoteVersion: null
	});

	const pkg = $derived(
		(page.data?.settings?.PKG_VERSION as string | undefined) ||
			publicEnv?.PKG_VERSION ||
			state.remoteVersion ||
			// Never paint a fake "0.0.0" before the build version is available.
			'…'
	);

	// Route context — resolved in the browser only, defensively (SSR has no location).
	const isLoginRoute = $derived(browser ? window.location.pathname.startsWith('/login') : false);
	const effectiveTransparent = $derived(transparent || isLoginRoute);
	// /setup renders this badge before any session exists, and the update check is
	// authenticated by design, so its outcome there can only ever be `unavailable`.
	// The install screen shows the installed version in the success colour instead —
	// a grey "check unavailable" badge described the check, not the version.
	const isSetupRoute = $derived(browser ? window.location.pathname.startsWith('/setup') : false);
	const isAdminUser = $derived(
		Boolean(
			(page.data?.user as { isAdmin?: boolean; role?: string } | undefined)?.isAdmin ||
			!!(page.data?.user as { isAdmin?: boolean } | undefined)?.isAdmin
		)
	);
	const skipRemoteCheck = $derived(isSetupRoute || isLoginRoute || !isAdminUser);

	const presentation = $derived(
		skipRemoteCheck ? PRESENTATION.current : PRESENTATION[state.outcome]
	);
	const severityStyle = $derived(SEVERITY_STYLES[presentation.severity]);
	const githubVersion = $derived(
		state.outcome === 'update' && state.latestVersion
			? state.latestVersion
			: state.remoteVersion || pkg
	);
	const isLoading = $derived(!skipRemoteCheck && state.outcome === 'loading');
	const versionStatusMessage = $derived(
		skipRemoteCheck
			? // No remote check runs here, so don't claim "up to date" — state the installed version.
				`Application version ${pkg}`
			: state.outcome === 'update' && state.latestVersion
				? `Update to v${state.latestVersion} recommended`
				: presentation.message
	);

	/** Resolved status — the callback prop and headless snippets consume this shape. */
	const versionStatus = $derived<VersionStatus>({
		pkg,
		githubVersion,
		badgeColor: SEVERITY_FILL[presentation.severity],
		badgeVariant: 'filled',
		versionStatusMessage,
		statusIcon: presentation.icon,
		statusSeverity: presentation.severity,
		isLoading,
		error: state.error,
		lastChecked: state.lastChecked
	});

	// Get appropriate ARIA label. WCAG 2.5.3 (label-content-name-mismatch): the
	// accessible name must CONTAIN the visible text, so it is prefixed with the
	// exact string the pill/badge paints instead of restating the version alone.
	const visibleVersionLabel = $derived.by(() => {
		if (effectiveTransparent) return `Ver. ${pkg}`;
		if (compact) return `v.${pkg}`;
		if (githubVersion && githubVersion !== pkg && !isLoading) {
			return `Ver. ${pkg} → ${githubVersion}`;
		}
		return `Ver. ${pkg}`;
	});

	const statusAriaLabel = $derived.by(() => {
		if (skipRemoteCheck) {
			return `${visibleVersionLabel}: application version ${pkg}`;
		}
		if (isLoading) {
			return `${visibleVersionLabel}: checking application version`;
		}
		if (state.error) {
			return `${visibleVersionLabel}: version check failed — ${state.error}`;
		}
		return `${visibleVersionLabel}: ${versionStatusMessage}`;
	});

	/** Maps one API payload onto the single state object. */
	function toState(data: UpdateCheckData | null): CheckState {
		const lastChecked = Date.now();

		if (!data) {
			return {
				error: 'No data received',
				lastChecked,
				latestVersion: null,
				outcome: 'unavailable',
				remoteVersion: null
			};
		}
		if (data.error) {
			return {
				error: data.error,
				lastChecked,
				latestVersion: null,
				outcome: 'remote-error',
				remoteVersion: data.currentVersion || null
			};
		}
		return {
			error: null,
			lastChecked,
			latestVersion: data.latestVersion,
			outcome: data.latestVersion && data.updateAvailable ? 'update' : 'current',
			remoteVersion: data.currentVersion || null
		};
	}

	/** Set by destroy/mount cleanup so late work never touches destroyed state. */
	let disposed = false;

	// `onDestroy` runs even when the component is destroyed before its `onMount`
	// callback (the login chooser branch is torn down immediately for an invite).
	onDestroy(() => {
		disposed = true;
	});

	async function checkVersion(): Promise<void> {
		if (disposed) return;
		// Read the location directly instead of the route `$derived`s: this callback is
		// async and may run for a component whose branch has already been destroyed.
		// /setup and /login have no session, so the authenticated check can only answer
		// 401 and the badge is presentational there (the transparent pill never repaints).
		if (
			(typeof window !== 'undefined' &&
				(window.location.pathname.startsWith('/setup') ||
					window.location.pathname.startsWith('/login'))) ||
			!isAdminUser
		) {
			return;
		}

		try {
			const response = await fetch(CHECK_ENDPOINT, {
				headers: { Accept: 'application/json' },
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
			});
			if (disposed) return;

			if (!response.ok) {
				// 401/403 is an authorization answer, not a failure: the update check is
				// authenticated by design (it performs an outbound GitHub lookup), so a
				// pre-auth surface (/setup, /login) legitimately cannot run it. Rendering
				// that as `unreachable` painted a red alert over the installed version and
				// implied the version machinery was broken.
				if (response.status === 401 || response.status === 403) {
					state = {
						error: null,
						lastChecked: Date.now(),
						latestVersion: null,
						outcome: 'unavailable',
						remoteVersion: null
					};
					return;
				}
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}

			const body: VersionApiResponse = await response.json();
			if (disposed) return;
			state = toState(body?.data ?? null);
		} catch (err) {
			// A request that settles after unmount must not write state or read the
			// deriveds below — Svelte reports that read as `derived_inert`.
			if (disposed) return;
			const message = err instanceof Error ? err.message || err.name : 'Unknown error';
			logger.debug(`[VersionCheck] Update check failed: ${message}`);
			state = {
				error: message,
				lastChecked: Date.now(),
				latestVersion: null,
				outcome: 'unreachable',
				remoteVersion: null
			};
		} finally {
			if (!disposed && !isLoading) onStatusChange?.(versionStatus);
		}
	}

	onMount(() => {
		void checkVersion();

		// One timer only: a hidden tab skips its tick (the outbound GitHub lookup is
		// pointless in the background) and gets a single catch-up check when it
		// becomes visible again — no second timer, no duplicate schedule.
		const interval = setInterval(() => {
			if (document.hidden) return;
			void checkVersion();
		}, CHECK_INTERVAL_MS);

		const handleVisibilityChange = () => {
			if (!document.hidden) void checkVersion();
		};
		document.addEventListener('visibilitychange', handleVisibilityChange);

		return () => {
			disposed = true;
			clearInterval(interval);
			document.removeEventListener('visibilitychange', handleVisibilityChange);
		};
	});
</script>

{#if children}
	<!-- Headless mode - render custom UI via snippet -->
	{@render children(versionStatus)}
{:else}
	{#if effectiveTransparent}
		<a
			href={GITHUB_RELEASES_URL}
			target="_blank"
			rel="noopener noreferrer"
			class="absolute inset-x-0 bottom-5 mx-auto flex items-center justify-between w-28 gap-2 rounded-full bg-surface-900/85 px-4 py-1 text-sm font-bold text-white transition-opacity duration-300 hover:opacity-90 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2"
			aria-label={statusAriaLabel}
			aria-live="polite"
		>
			<!-- Transparent mode — fixed neutral pill: status never repaints it, so no
			     critical ping either (a pre-auth check failure is not actionable here). -->
			<span class="text-white/70">Ver.</span>
			<span class="text-white">{pkg}</span>
		</a>
	{:else}
		<SystemTooltip title={versionStatusMessage}>
			<Badge
				href={GITHUB_RELEASES_URL}
				target="_blank"
				rel="noopener noreferrer"
				variant={severityStyle.badge}
				size="md"
				class={
					compact
						? 'inline-flex items-center gap-1 text-xs font-medium hover:opacity-80 focus:opacity-80 px-2 py-0.5 focus:outline-none focus:ring-2 focus:ring-primary-500'
						: 'inline-flex items-center gap-1.5 text-xs font-medium hover:opacity-80 focus:opacity-80 focus:outline-none focus:ring-2 focus:ring-primary-500'
				}
				aria-label={statusAriaLabel}
				aria-live="polite"
			>
				<!-- Standard/Compact mode -->
				<span>
					{#if compact}
						v.{pkg}
					{:else}
						Ver. {pkg}
						{#if githubVersion && githubVersion !== pkg && !isLoading}
							<span>→ {githubVersion}</span>
						{/if}
					{/if}
				</span>

				<!-- Status dot removed: the badge colour already carries the status, and a dot
				     inside the filled badge rendered hue-on-hue — it could never be read as a
				     signal (grey/blue on the success fill). -->
			</Badge>
		</SystemTooltip>
	{/if}

	<!-- Error toast/message (optional - only shown if critical) -->
	{#if state.error && presentation.severity === 'critical' && !compact && !transparent}
		<div
			class="mt-2 rounded border-s-4 border-error-500 bg-error-500/10 p-2 text-xs text-error-600 dark:bg-error-900/20 dark:text-error-400"
			role="alert"
		>
			<strong>Version check failed:</strong>
			{state.error}
		</div>
	{/if}
{/if}
