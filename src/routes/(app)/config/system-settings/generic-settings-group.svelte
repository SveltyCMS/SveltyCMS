<!--
@file  src/routes/(app)/config/system-settings/generic-settings-group.svelte

@component
**Generic component for rendering any settings group**

Handles all field types and validation automatically

### Props
- `group`: The settings group to render, containing fields and metadata.
- `initialValues`: Server-loaded group values (hydrates the form without a client fetch).

### Feature:
- Handles all field types including text, number, boolean, password, select, multi-select, language picker, log level picker, and array inputs
-->
<script lang="ts">
	// Components
	import SystemTooltip from '@src/components/system/system-tooltip.svelte';
	import { toast } from '@src/stores/toast.svelte.ts';
	import iso6391 from '@utils/iso639-1.json';
	import { getLanguageName } from '@utils/language-utils';
	import { getTextDirection } from '@utils/string';
	import { logger } from '@utils/logger';
	import { lazyModule } from '@utils/lazy-module';

	const loadSettingsRemote = lazyModule(() => import('./settings.remote'));
	import {
		button_add,
		common_error,
		common_saving,
		setup_badge_english_ui,
		setup_badge_rtl,
		setup_badge_translated,
		setup_label_default_system_language,
		setup_label_system_languages,
		setup_note_machine_translate,
		setup_search_languages,
		setup_search_placeholder,
		settings_add_language_aria,
		settings_add_log_level,
		settings_array_hint,
		settings_configured_in_env,
		settings_default_values_detected_body,
		settings_default_values_detected_title,
		settings_discard,
		settings_example,
		settings_export_group_json,
		settings_import_group_json_file,
		settings_import_json,
		settings_inlang_added,
		settings_inlang_status_pending,
		settings_inlang_status_ready,
		settings_languages_content_heading,
		settings_languages_system_heading,
		settings_loading,
		settings_no_matches,
		settings_remove_language,
		settings_remove_log_level,
		settings_reset_defaults,
		settings_restart_required_body,
		settings_restart_required_title,
		settings_search_languages,
		settings_status_dynamic,
		settings_status_environment,
		settings_status_fields,
		settings_status_loaded,
		settings_status_settings,
		settings_system_operational
	} from '@src/paraglide/messages';
	import { BUNDLED_SYSTEM_LOCALES, isCompiledSystemLocale } from '@utils/system-locale';
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import { showConfirm } from '@utils/modal.svelte';
	import { deepClone } from '@utils/native-utils';
	import { onMount, tick, untrack } from 'svelte';
	import type { SvelteSet } from 'svelte/reactivity';
	import Alert from '@components/ui/alert.svelte';
	import Badge from '@components/ui/badge.svelte';
	import Checkbox from '@components/ui/checkbox.svelte';
	import GroupIcon from '@src/components/group-icon.svelte';
	import HelpIcon from '@components/ui/help-icon.svelte';
	import Input from '@components/ui/input.svelte';
	import Select from '@components/ui/select.svelte';
	import StickyActions from '@components/ui/sticky-actions.svelte';
	import { getThemeContext } from '@components/ui/theme-context.svelte';

	// Remote Functions
	// Remote Functions — loaded dynamically for code splitting

	// Types and Utilities
	import type { SettingField, SettingGroup } from '@src/services/system/settings-groups.meta';
	import {
		initializeGroupValues,
		validateSettingField,
		validateAllSettingFields,
		hasEmptyConfigFields,
		hasUnsavedSettingChanges,
		parseImportedGroupJson,
		mergeImportedGroupValues
	} from './settings-utils';

	// Log levels from logger.svelte.ts
	const LOG_LEVELS = ['none', 'fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;
	type LogLevel = (typeof LOG_LEVELS)[number];

	interface Props {
		group: SettingGroup;
		/** Server-loaded values for this group; `null` falls back to the remote fetch. */
		initialValues?: Record<string, unknown> | null;
		groupsNeedingConfig: SvelteSet<string>;
		onUnsavedChanges?: (hasChanges: boolean) => void;
		/** Parent may call fire() to save; discard() reverts local edits; reset() resets group */
		saveTrigger?: { fire: () => void; discard?: () => void; reset?: () => void };
		saving?: boolean;
		children?: import('svelte').Snippet;
	}

	let {
		group,
		initialValues = null,
		groupsNeedingConfig,
		onUnsavedChanges,
		saveTrigger = $bindable(),
		saving = $bindable(false),
		children
	}: Props = $props();

	let loading = $state(untrack(() => initialValues === null));
	let error = $state<string | null>(null);
	// Eagerly initialize with server values (or safe defaults): binding `undefined`
	// into a `$bindable()` prop with a fallback (e.g. <Select value=$bindable('')>)
	// throws `props_invalid_value` during hydration. loadSettings() later replaces
	// values only for the on-demand path (reset / save).
	// untrack: intentional one-time seed from initial props (not reactive re-init).
	let values = $state<Record<string, unknown>>(
		untrack(() => initializeGroupValues(group.fields, initialValues ?? {}))
	);
	let originalValues = $state<Record<string, unknown>>(
		untrack(() => (initialValues === null ? {} : deepClone(values)))
	); // Track original values
	let errors = $state<Record<string, string>>({});
	let hasEmptyRequiredFields = $state(false);
	let importInputEl = $state<HTMLInputElement | null>(null);

	// Redis Live Test Connection State
	let testingRedis = $state(false);
	let redisTestResult = $state<{
		success: boolean;
		message?: string;
		latencyMs?: number;
		error?: string;
	} | null>(null);

	async function runRedisTest() {
		testingRedis = true;
		redisTestResult = null;
		try {
			const { testRedisConnection } = await import('./admin.remote');
			const res = await testRedisConnection({
				host: (values.REDIS_HOST as string) || 'localhost',
				port: Number(values.REDIS_PORT) || 6379,
				password: (values.REDIS_PASSWORD as string) || undefined
			});
			redisTestResult = res;
		} catch (err) {
			redisTestResult = {
				success: false,
				error: err instanceof Error ? err.message : String(err)
			};
		} finally {
			testingRedis = false;
		}
	}

	// Optimize: Use $derived instead of $effect for unsaved changes.
	// Guard on !loading: while the initial load is in flight, `originalValues` is not
	// populated yet, so a naive comparison would treat the seeded defaults as edits and
	// trigger a false "unsaved changes" navigation prompt. A FAILED load is not blocked:
	// the catch block seeds both `values` and `originalValues` with the same fallback, so
	// edits stay correctly detectable — the save bar must not be locked forever just
	// because the initial load errored (the error alert is the user's signal to retry).
	let hasUnsavedChanges = $derived(!loading && hasUnsavedSettingChanges(values, originalValues));

	/**
	 * A field whose inline error is currently visible blocks the save. Range errors
	 * are raised while typing (AUD-020), so Save must not stay enabled for a value
	 * the browser itself marks invalid (`min`/`max`). Read-only fields are excluded:
	 * their value comes from the environment and the user cannot correct it here.
	 */
	let hasInvalidField = $derived(
		group.fields.some((field) => !field.readonly && Boolean(errors[field.key]))
	);

	// Notify parent component when hasUnsavedChanges changes
	$effect(() => {
		if (onUnsavedChanges) {
			onUnsavedChanges(hasUnsavedChanges);
		}
	});

	// Wire up saveTrigger / discard / reset for parent shell actions
	$effect(() => {
		if (saveTrigger) {
			saveTrigger.fire = saveSettings;
			saveTrigger.discard = discardChanges;
			saveTrigger.reset = resetToDefaults;
		}
	});

	const showPassword = $state<Record<string, boolean>>({}); // Track password visibility per field
	const showLanguagePicker = $state<Record<string, boolean>>({}); // Track language picker visibility per field
	const languageSearch = $state<Record<string, string>>({}); // Track search input per field
	const showLogLevelPicker = $state<Record<string, boolean>>({}); // Track log level picker visibility per field
	const theme = getThemeContext();
	const stickyBarEnabled = $derived(theme?.features?.stickyActionBar ?? false);

	// Derived fields for special layouts
	const defaultLangField = $derived(group.fields.find((f) => f.key === 'DEFAULT_CONTENT_LANGUAGE'));
	const availableLangsField = $derived(
		group.fields.find((f) => f.key === 'AVAILABLE_CONTENT_LANGUAGES')
	);
	const baseLocaleField = $derived(group.fields.find((f) => f.key === 'BASE_LOCALE'));
	const localesField = $derived(group.fields.find((f) => f.key === 'LOCALES'));

	// Check if there are empty or placeholder values that need configuration
	function checkForEmptyFields() {
		hasEmptyRequiredFields = hasEmptyConfigFields(group.fields, values);

		// Update the store
		if (hasEmptyRequiredFields) {
			groupsNeedingConfig.add(group.id);
		} else {
			groupsNeedingConfig.delete(group.id);
		}
	}

	/** Revert local edits to last loaded/saved originals */
	function discardChanges() {
		values = deepClone(originalValues);
		errors = {};
		error = null;
		checkForEmptyFields();
		toast.info({ description: 'Discarded unsaved changes' });
	}

	/** Import a previously exported group JSON file into the form (does not auto-save) */
	async function handleImportFile(event: Event) {
		const input = event.target as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;

		try {
			const text = await file.text();
			const result = parseImportedGroupJson(text, group);
			if (!result.ok) {
				toast.error({ description: result.error });
				return;
			}
			values = mergeImportedGroupValues(group.fields, values, result.values);
			errors = {};
			checkForEmptyFields();
			toast.success({
				description: `Imported ${Object.keys(result.values).length} field(s) into ${group.name}. Review and save.`
			});
		} catch (err) {
			toast.error({
				description: err instanceof Error ? err.message : 'Failed to import settings file'
			});
		} finally {
			input.value = '';
		}
	}

	// Load current values
	async function loadSettings(bypassCache = false) {
		loading = true;
		error = null;

		try {
			// Load values via Remote Function
			const { loadSettingsGroup } = await loadSettingsRemote();
			const data = await loadSettingsGroup({ groupId: group.id, bypassCache });

			if (data.success && data.values) {
				const initializedValues = initializeGroupValues(group.fields, data.values || {});

				if (
					group.id === 'site' &&
					(!initializedValues.TIMEZONE || initializedValues.TIMEZONE === '')
				) {
					try {
						initializedValues.TIMEZONE =
							Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin';
					} catch {
						initializedValues.TIMEZONE = 'Europe/Berlin';
					}
				}

				values = initializedValues;
				// Store a deep copy of original values
				originalValues = deepClone(values);
				checkForEmptyFields(); // Check if configuration is needed
			} else {
				throw new Error(data.error || 'Failed to load settings');
			}
		} catch (err) {
			logger.error(`[${group.id}] Load error:`, err);
			error = err instanceof Error ? err.message : 'Failed to load settings';
			// Initialize all fields to safe defaults so the UI doesn't crash
			const fallback = initializeGroupValues(group.fields, {});
			values = fallback;
			originalValues = deepClone(fallback);
		} finally {
			loading = false;
			// Ensure Svelte has flushed DOM updates before callers check input values
			await tick();
		}
	}

	// Utility: Display language name using Intl.DisplayNames API
	function displayLanguage(code: string): string {
		try {
			return getLanguageName(code);
		} catch {
			return code.toUpperCase();
		}
	}

	// Utility: Get appropriate icon for field
	function getFieldIcon(field: SettingField): string {
		// Check field key patterns first
		const key = field.key.toLowerCase();
		if (key.includes('email') || key.includes('smtp_user')) {
			return 'mdi:email';
		}
		if (key.includes('security') || key.includes('secret') || key.includes('token')) {
			return 'mdi:lock';
		}
		if (key.includes('host') || key.includes('url') || key.includes('domain')) {
			return 'mdi:web';
		}
		if (key.includes('port')) {
			return 'mdi:power-plug';
		}
		if (key.includes('database') || key.includes('db')) {
			return 'mdi:database';
		}
		if (key.includes('path') || key.includes('folder') || key.includes('directory')) {
			return 'mdi:folder';
		}
		if (key.includes('log') || key.includes('logging')) {
			return 'mdi:math-log';
		}
		if (key.includes('cache')) {
			return 'mdi:cached';
		}
		if (key.includes('timeout') || key.includes('duration') || key.includes('ttl')) {
			return 'mdi:timer';
		}
		if (key.includes('limit') || key.includes('max') || key.includes('min')) {
			return 'mdi:speedometer';
		}
		if (key.includes('enable') || key.includes('allow')) {
			return 'mdi:toggle-switch';
		}
		if (key.includes('jwt')) {
			return 'mdi:key';
		}
		if (key.includes('oauth') || key.includes('auth')) {
			return 'mdi:shield-account';
		}
		if (key.includes('redis')) {
			return 'mdi:database-cog';
		}
		if (key.includes('smtp')) {
			return 'mdi:email-send';
		}
		if (key.includes('site') || key.includes('name')) {
			return 'mdi:web-box';
		}
		if (key.includes('storage')) {
			return 'mdi:harddisk';
		}
		if (key.includes('backup')) {
			return 'mdi:backup-restore';
		}

		// Check field type
		if (field.type === 'boolean') {
			return 'mdi:toggle-switch-outline';
		}
		if (field.type === 'number') {
			return 'mdi:numeric';
		}
		if (field.type === 'array') {
			return 'mdi:format-list-bulleted';
		}
		if (field.type === 'select') {
			return 'mdi:form-dropdown';
		}
		if (field.type === 'security') {
			return 'mdi:lock';
		}
		if (field.type === 'loglevel-multi') {
			return 'mdi:math-log';
		}

		// Default icon
		return 'mdi:text-box';
	}

	// Helper for language picker
	function toggleLanguage(fieldKey: string, langCode: string) {
		const currentValues = (values[fieldKey] as string[]) || [];
		if (currentValues.includes(langCode)) {
			values[fieldKey] = currentValues.filter((code) => code !== langCode);
		} else {
			values[fieldKey] = [...currentValues, langCode];
		}
		// Trigger validation
		const field = group.fields.find((f: SettingField) => f.key === fieldKey);
		if (field) {
			const validationError = validateField(field, values[fieldKey]);
			if (validationError) {
				errors[fieldKey] = validationError;
			} else {
				delete errors[fieldKey];
			}
		}
	}

	function removeLanguage(fieldKey: string, langCode: string) {
		const currentValues = (values[fieldKey] as string[]) || [];

		// Safeguard warning modal if a content language is being removed
		if (fieldKey === 'AVAILABLE_CONTENT_LANGUAGES') {
			if (currentValues.length <= 1) {
				toast.error({ description: 'At least one content language must remain enabled.' });
				return;
			}
			const langName = displayLanguage(langCode);
			showConfirm({
				title: 'Disable Content Language',
				body: `Are you sure you want to disable <strong>${langName} (${langCode})</strong>?<br/><br/><span class="text-error-500 text-xs">Existing content authored in this language will remain in the database, but editors will no longer be able to select or edit this language in collection forms.</span>`,
				confirmText: 'Disable Language',
				onConfirm: () => {
					performRemoveLanguage(fieldKey, langCode);
					// If the default content language was removed, reset it to the first available language
					if (values.DEFAULT_CONTENT_LANGUAGE === langCode) {
						const remaining = (values[fieldKey] as string[]) || [];
						values.DEFAULT_CONTENT_LANGUAGE = remaining[0] || 'en';
					}
				}
			});
			return;
		}

		performRemoveLanguage(fieldKey, langCode);
	}

	function performRemoveLanguage(fieldKey: string, langCode: string) {
		const currentValues = (values[fieldKey] as string[]) || [];
		values[fieldKey] = currentValues.filter((code) => code !== langCode);
		// Trigger validation
		const field = group.fields.find((f: SettingField) => f.key === fieldKey);
		if (field) {
			const validationError = validateField(field, values[fieldKey]);
			if (validationError) {
				errors[fieldKey] = validationError;
			} else {
				delete errors[fieldKey];
			}
		}
	}

	// Helper for log level picker
	function toggleLogLevel(fieldKey: string, level: LogLevel) {
		const currentValues = (values[fieldKey] as LogLevel[]) || [];
		if (currentValues.includes(level)) {
			values[fieldKey] = currentValues.filter((l) => l !== level);
		} else {
			values[fieldKey] = [...currentValues, level];
		}
		// Trigger validation
		const field = group.fields.find((f: SettingField) => f.key === fieldKey);
		if (field) {
			const validationError = validateField(field, values[fieldKey]);
			if (validationError) {
				errors[fieldKey] = validationError;
			} else {
				delete errors[fieldKey];
			}
		}
	}

	function removeLogLevel(fieldKey: string, level: LogLevel) {
		const currentValues = (values[fieldKey] as LogLevel[]) || [];
		values[fieldKey] = currentValues.filter((l) => l !== level);
		// Trigger validation
		const field = group.fields.find((f: SettingField) => f.key === fieldKey);
		if (field) {
			const validationError = validateField(field, values[fieldKey]);
			if (validationError) {
				errors[fieldKey] = validationError;
			} else {
				delete errors[fieldKey];
			}
		}
	}

	// Validate a single field (shared pure helper)
	function validateField(field: SettingField, value: unknown): string | null {
		return validateSettingField(field, value);
	}

	// Validate all fields
	function validateAll(): boolean {
		errors = validateAllSettingFields(group.fields, values);
		return Object.keys(errors).length === 0;
	}

	import { modalState } from '@utils/modal.svelte';
	import { page } from '$app/state';
	import Button from '@components/ui/button.svelte';
	import { nowISODateString } from '@utils/date';

	// ... previous code until saveSettings ...

	// Save settings
	async function saveSettings() {
		if (!validateAll()) {
			error = 'Please fix the validation errors';
			return;
		}

		const oldPasswordMinLength = originalValues['PASSWORD_MIN_LENGTH'] as number;
		const newPasswordMinLength = values['PASSWORD_MIN_LENGTH'] as number;

		saving = true;
		error = null;

		try {
			const { saveSettingsGroup } = await loadSettingsRemote();
			const data = await saveSettingsGroup({ groupId: group.id, values });

			if (data.success) {
				if (Array.isArray(values.LOCALES)) {
					publicEnv.LOCALES = values.LOCALES as string[];
				}
				if (typeof values.BASE_LOCALE === 'string') {
					publicEnv.BASE_LOCALE = values.BASE_LOCALE;
				}

				const inlang = data.inlang;
				if (inlang?.added?.length) {
					toast.success({
						description: settings_inlang_added({
							locales: inlang.added.join(', '),
							status:
								inlang.translated && inlang.compiled
									? settings_inlang_status_ready()
									: settings_inlang_status_pending()
						}),
						duration: 12_000
					});
				} else {
					let message = `${group.name} settings saved successfully!`;
					if (group.requiresRestart) {
						message += ' Server restart required for changes to take effect.';
						toast.warning({
							title: 'Restart Required',
							description:
								'One or more settings in this group require a server restart to take effect.',
							duration: 10000
						});
					}
					toast.success({ description: message });
				}

				// Check if password policy changed and if current user is affected
				if (newPasswordMinLength && newPasswordMinLength > (oldPasswordMinLength || 0)) {
					const currentUser = page.data.user;
					// We don't have the user's plain password, but we can check if they've been informed.
					// In reality, the server doesn't know the password length easily from the hash without checking at login.
					// However, if the admin just changed it, we should warn them.
					toast.warning({
						title: 'Password Policy Updated',
						description: `The minimum password length is now ${newPasswordMinLength} characters. Your current password might be too short for future updates.`,
						action: {
							label: 'Update Now',
							onClick: async () => {
								const ModalEditForm = (await import('@components/user/modal-edit-form.svelte'))
									.default;
								modalState.trigger(ModalEditForm, {
									user_id: currentUser._id,
									username: currentUser.username,
									email: currentUser.email,
									role: currentUser.role,
									isGivenData: true
								});
							}
						},
						duration: 15000
					});
				}

				await loadSettings(true); // Bypass cache after save - this also resets originalValues
				checkForEmptyFields(); // Update the warning status after save
			} else {
				error = data.error || 'Failed to save settings';
			}
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to save settings';
		} finally {
			saving = false;
		}
	}

	// Export current group settings
	function exportGroup() {
		const blob = new Blob([JSON.stringify({ [group.id]: values }, null, 2)], {
			type: 'application/json'
		});
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `sveltycms-settings-${group.id}-${nowISODateString().slice(0, 10)}.json`;
		a.click();
		URL.revokeObjectURL(url);
	}

	// Reset to defaults (with confirmation)
	async function resetToDefaults() {
		showConfirm({
			title: 'Reset Settings',
			body: `Are you sure you want to reset all <strong>${group.name}</strong> settings to their default values? This action cannot be undone.`,
			onConfirm: async () => {
				saving = true;
				error = null;

				try {
					const { resetSettingsGroup } = await loadSettingsRemote();
					const data = await resetSettingsGroup(group.id);

					if (data.success) {
						toast.success(`${group.name} settings reset to defaults!`);
						await loadSettings(true); // Bypass cache after reset
						checkForEmptyFields(); // Re-check after reset
					} else {
						error = data.error || 'Failed to reset settings';
						toast.error({ description: error || 'Failed to reset settings' });
					}
				} catch (err) {
					error = err instanceof Error ? err.message : 'Failed to reset settings';
					toast.error({ description: error || 'Failed to reset settings' });
				} finally {
					saving = false;
				}
			}
		});
	}

	// Format duration for display
	function formatDuration(seconds: number): string {
		if (seconds < 60) {
			return `${seconds}s`;
		}
		if (seconds < 3600) {
			return `${Math.floor(seconds / 60)}m`;
		}
		const hours = Math.floor(seconds / 3600);
		const mins = Math.floor((seconds % 3600) / 60);
		return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
	}

	// Detect Season Region based on timezone
	function detectSeasonRegion(timezone: string): string {
		const tz = timezone.toLowerCase();
		if (
			tz.includes('amsterdam') ||
			tz.includes('berlin') ||
			tz.includes('paris') ||
			tz.includes('london') ||
			tz.includes('rome') ||
			tz.includes('madrid') ||
			tz.includes('vienna') ||
			tz.includes('brussels') ||
			tz.includes('zurich') ||
			tz.includes('oslo') ||
			tz.includes('stockholm') ||
			tz.includes('helsinki') ||
			tz.includes('copenhagen') ||
			tz.includes('dublin') ||
			tz.includes('lisbon') ||
			tz.includes('athens')
		) {
			return 'Western_Europe';
		}
		if (
			tz.includes('calcutta') ||
			tz.includes('kolkata') ||
			tz.includes('katmandu') ||
			tz.includes('kathmandu') ||
			tz.includes('dhaka') ||
			tz.includes('colombo') ||
			tz.includes('delhi') ||
			tz.includes('mumbai') ||
			tz.includes('karachi') ||
			tz.includes('chennai') ||
			tz.includes('bengaluru')
		) {
			return 'South_Asia';
		}
		if (
			tz.includes('tokyo') ||
			tz.includes('seoul') ||
			tz.includes('shanghai') ||
			tz.includes('hong_kong') ||
			tz.includes('taipei') ||
			tz.includes('singapore') ||
			tz.includes('beijing') ||
			tz.includes('bangkok') ||
			tz.includes('jakarta') ||
			tz.includes('manila') ||
			tz.includes('hanoi') ||
			tz.includes('kuala_lumpur')
		) {
			return 'East_Asia';
		}
		return 'Global';
	}

	// Handle array input (comma-separated)
	function handleArrayInput(field: SettingField, event: Event) {
		const input = (event.target as HTMLInputElement).value;
		values[field.key] = input
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s.length > 0);
	}

	// Get array display value
	function getArrayValue(key: string): string {
		const val = values[key];
		if (Array.isArray(val)) {
			return val.join(', ');
		}
		return '';
	}

	// Close language picker on click outside
	$effect(() => {
		const openPickers = Object.keys(showLanguagePicker).filter((key) => showLanguagePicker[key]);
		if (openPickers.length === 0) {
			return;
		}

		const handler = (e: MouseEvent) => {
			openPickers.forEach((key) => {
				const el = document.getElementById(`${key}-lang-picker`);
				if (el && !el.contains(e.target as Node)) {
					showLanguagePicker[key] = false;
				}
			});
		};

		document.addEventListener('mousedown', handler);
		return () => document.removeEventListener('mousedown', handler);
	});

	// Close log level picker on click outside
	$effect(() => {
		const openPickers = Object.keys(showLogLevelPicker).filter((key) => showLogLevelPicker[key]);
		if (openPickers.length === 0) {
			return;
		}

		const handler = (e: MouseEvent) => {
			openPickers.forEach((key) => {
				const el = document.getElementById(`${key}-loglevel-picker`);
				if (el && !el.contains(e.target as Node)) {
					showLogLevelPicker[key] = false;
				}
			});
		};

		document.addEventListener('mousedown', handler);
		return () => document.removeEventListener('mousedown', handler);
	});

	onMount(() => {
		if (initialValues === null) {
			loadSettings();
		} else {
			// Server payload already hydrated the form; keep the shared warning store in sync.
			checkForEmptyFields();
		}
	});
</script>

<div class="space-y-4 max-w-full pb-2">
	<!-- Header -->
	<div class="mb-2">
		<h2 class="mb-2 text-xl font-bold md:text-2xl">
			<span class="me-2">
				<GroupIcon icon={group.icon} />
			</span>
			{group.name}
		</h2>
		<p class="text-sm text-(--admin-text-muted)">{group.description}</p>
	</div>

	<!-- Restart Warning -->
	{#if group.requiresRestart}
		<Alert variant="warning" title={settings_restart_required_title()} class="mb-4">
			{settings_restart_required_body()}
		</Alert>
	{/if}

	<!-- Default Values Notice -->
	{#if hasEmptyRequiredFields && group.id !== 'languages'}
		<Alert variant="error" title={settings_default_values_detected_title()} class="mb-4">
			{settings_default_values_detected_body()}
		</Alert>
	{/if}

	<!-- Loading overlay — preserves form DOM so input bindings survive loadSettings refresh -->
	{#if loading}
		<div class="flex items-center justify-center p-12">
			<p class="text-(--admin-text-muted)">{settings_loading()}</p>
		</div>
	{/if}

	<!-- Settings Form — always rendered, visually hidden during loading -->
	<div style={loading ? 'visibility: hidden; position: absolute;' : ''}>
		<!-- Error Message -->
		{#if error}
			<Alert variant="error" title={common_error()} class="mb-4">
				{error}
			</Alert>
		{/if}

		<form
			id="settings-group-form"
			/* Never let the browser treat a settings field as a login form: Chrome
			   offers the admin's saved CMS credential for any password input it
			   thinks belongs to one (AUD-004). */
			autocomplete="off"
			onsubmit={(e) => {
				e.preventDefault();
				saveSettings();
			}}
			class="space-y-4 md:space-y-6"
		>
			<!-- Special Layout for Languages Group -->
			{#if group.id === 'languages'}
				<div class="grid grid-cols-1 gap-6 md:grid-cols-2">
					<!-- Left Column: Default Content Language + Available Content Languages -->
					<div
						class="space-y-3 rounded border border-(--admin-border-default) bg-surface-500/10 p-4 dark:bg-surface-800/40"
					>
						<p
							class="text-xs font-bold uppercase tracking-wider text-tertiary-500 dark:text-primary-500"
						>
							{settings_languages_content_heading()}
						</p>
						{#if defaultLangField}
							<div>
								<label
									for={defaultLangField.key}
									class="mb-1 flex items-center gap-1 text-sm font-medium"
								>
									<iconify-icon
										icon="mdi:book-open-page-variant"
										width="18"
										class="text-tertiary-500 dark:text-primary-500"
									></iconify-icon>
									<span>{defaultLangField.label}</span>
									{#if defaultLangField.required}
										<span class="text-error-500">*</span>
									{/if}
									<SystemTooltip title={defaultLangField.description}>
										<HelpIcon ariaLabel="Field information" />
									</SystemTooltip>
								</label>
								<Select
									id={defaultLangField.key}
									bind:value={values[defaultLangField.key] as string}
									options={((values.AVAILABLE_CONTENT_LANGUAGES as string[])?.length > 0
										? (values.AVAILABLE_CONTENT_LANGUAGES as string[])
										: ['en']
									).map((langCode) => ({
										value: langCode,
										label: `${displayLanguage(langCode)} (${langCode})`
									}))}
									placeholder={`Select ${defaultLangField.label}...`}
									required={defaultLangField.required}
									error={errors[defaultLangField.key]}
									onchange={() => (errors[defaultLangField.key] = '')}
								/>
							</div>
						{/if}

						{#if availableLangsField}
							<div>
								<div
									class="mb-1 flex items-center justify-between gap-1 text-sm font-medium tracking-wide"
								>
									<div class="flex items-center gap-1">
										<iconify-icon
											icon="mdi:book-multiple"
											width="14"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										<span>{availableLangsField.label}</span>
										{#if availableLangsField.required}
											<span class="text-error-500">*</span>
										{/if}
										<SystemTooltip title={availableLangsField.description}>
											<HelpIcon ariaLabel="Field information" />
										</SystemTooltip>
									</div>
									{#if !availableLangsField.readonly}
										<Button
											variant="primary"
											size="sm"
											type="button"
											onclick={() => {
												showLanguagePicker[availableLangsField.key] = true;
												languageSearch[availableLangsField.key] = '';
											}}
											aria-haspopup="dialog"
											aria-expanded={showLanguagePicker[availableLangsField.key]}
											aria-controls="{availableLangsField.key}-lang-picker"
											rounded
											class="font-medium"
										>
											<iconify-icon icon="mdi:plus" width="14"></iconify-icon>
											<span>{button_add()}</span>
										</Button>
									{/if}
								</div>
								<div class="relative">
									<div
										class="flex min-h-10 flex-wrap items-center gap-2 rounded border p-2 {errors[
											availableLangsField.key
										]
											? 'border-error-500 bg-error-500/10 dark:bg-error-900/20'
											: 'border-(--admin-border-default) bg-surface-500/10 dark:bg-surface-700/40'}"
									>
										{#if (values[availableLangsField.key] as string[])?.length > 0}
											{const languages = $derived(values[availableLangsField.key] as string[])}
											{#each languages as langCode (langCode)}
												<Badge
													variant="tertiary"
													size="sm"
													class="group hover:brightness-110 dark:bg-primary-500 dark:text-surface-950 dark:hover:brightness-110"
												>
													<span class="text-xs font-medium">
														{displayLanguage(langCode)} ({langCode})
													</span>
													{#if !availableLangsField.readonly}
														<Button
															variant="transparent"
															size="sm"
															type="button"
															class="h-auto! min-w-0! -me-1 p-0.5! rounded-full hover:bg-surface-500/20"
															onclick={() =>
																removeLanguage(availableLangsField.key, langCode as string)
															}
															aria-label={settings_remove_language({ langCode })}
														>
															<iconify-icon icon="mdi:close" width="12"></iconify-icon>
														</Button>
													{/if}
												</Badge>
											{/each}
										{:else if availableLangsField.placeholder}
											<span class="text-(--admin-text-muted) dark:text-surface-50 text-xs">
												{availableLangsField.placeholder}
											</span>
										{/if}
									</div>

									<!-- Language Picker Dropdown -->
									{#if showLanguagePicker[availableLangsField.key]}
										<div
											id="{availableLangsField.key}-lang-picker"
											class="absolute inset-s-0 top-full z-20 mt-2 w-64 rounded border border-(--admin-border-default) bg-(--admin-bg-overlay) p-2 shadow-lg"
											role="dialog"
											aria-label={settings_add_language_aria()}
											tabindex="-1"
										>
											<Input
												placeholder={setup_search_placeholder()}
												bind:value={languageSearch[availableLangsField.key]}
												aria-label={settings_search_languages()}
												inputClass="text-xs py-1"
												class="mb-2"
											/>
											<div class="max-h-48 overflow-auto">
												{#each
													iso6391.filter((lang: { code: string; name: string; native: string }) => {
														const search = (
															languageSearch[availableLangsField.key] || ''
														).toLowerCase();
														const currentValues =
															(values[availableLangsField.key] as string[]) || [];
														return (
															!currentValues.includes(lang.code) &&
															(search === '' ||
																lang.name.toLowerCase().includes(search) ||
																lang.native.toLowerCase().includes(search) ||
																lang.code.toLowerCase().includes(search))
														);
													}) as lang (lang.code)
												}
													<Button
														variant="transparent"
														size="sm"
														type="button"
														class="h-auto! w-full justify-between rounded px-2! py-1! text-start text-xs! font-normal! hover:bg-tertiary-500/10 dark:bg-primary-500/10 dark:hover:bg-primary-500/20"
														onclick={() => {
															toggleLanguage(availableLangsField.key, lang.code);
															showLanguagePicker[availableLangsField.key] = false;
															// Set as default if it's the first language
															if (
																!(values[availableLangsField.key] as string[])?.length ||
																!values.DEFAULT_CONTENT_LANGUAGE
															) {
																values.DEFAULT_CONTENT_LANGUAGE = lang.code;
															}
														}}
													>
														<span>{lang.native} ({lang.code})</span>
														<iconify-icon
															icon="mdi:plus-circle-outline"
															width="14"
															class="text-tertiary-500 dark:text-primary-500"
														></iconify-icon>
													</Button>
												{:else}
													<p class="px-1 py-2 text-center text-[11px] text-(--admin-text-muted)">
														{settings_no_matches()}
													</p>
												{/each}
											</div>
										</div>
									{/if}
								</div>
								{#if errors[availableLangsField.key]}
									<div class="mt-1 text-xs text-error-500">{errors[availableLangsField.key]}</div>
								{/if}
								{#if availableLangsField.placeholder}
									<p class="mt-1 text-[10px] text-(--admin-text-muted)">
										{settings_example()}
										{availableLangsField.placeholder}
									</p>
								{/if}
							</div>
						{/if}
					</div>
					<!-- Right Column: Default System Language + System Languages -->
					<div
						class="space-y-3 rounded border border-(--admin-border-default) bg-surface-500/10 p-4 dark:bg-surface-800/40"
						data-testid="settings-system-languages"
					>
						<p
							class="text-xs font-bold uppercase tracking-wider text-tertiary-500 dark:text-primary-500"
						>
							{settings_languages_system_heading()}
						</p>
						{#if baseLocaleField}
							<div data-testid="settings-field-BASE_LOCALE">
								<label
									for={baseLocaleField.key}
									class="mb-1 flex items-center gap-1 text-sm font-medium"
								>
									<iconify-icon
										icon="mdi:translate"
										width="18"
										class="text-tertiary-500 dark:text-primary-500"
									></iconify-icon>
									<span>{setup_label_default_system_language()}</span>
									{#if baseLocaleField.required}
										<span class="text-error-500">*</span>
									{/if}
									<SystemTooltip title={baseLocaleField.description}>
										<HelpIcon ariaLabel="Field information" />
									</SystemTooltip>
								</label>
								<Select
									id={baseLocaleField.key}
									bind:value={values[baseLocaleField.key] as string}
									options={((values.LOCALES as string[])?.length > 0
										? (values.LOCALES as string[])
										: ['en']
									).map((langCode) => ({
										value: langCode,
										label: `${displayLanguage(langCode)} (${langCode})`
									}))}
									placeholder={`Select ${baseLocaleField.label}...`}
									required={baseLocaleField.required}
									error={errors[baseLocaleField.key]}
									onchange={() => (errors[baseLocaleField.key] = '')}
								/>
							</div>
						{/if}

						{#if localesField}
							<div data-testid="settings-field-LOCALES">
								<div
									class="mb-1 flex items-center justify-between gap-1 text-sm font-medium tracking-wide"
								>
									<div class="flex items-center gap-1">
										<iconify-icon
											icon="mdi:translate-variant"
											width="14"
											class="text-tertiary-500 dark:text-primary-500"
										></iconify-icon>
										<span>{setup_label_system_languages()}</span>
										{#if localesField.required}
											<span class="text-error-500">*</span>
										{/if}
										<SystemTooltip title={localesField.description}>
											<HelpIcon ariaLabel="Field information" />
										</SystemTooltip>
									</div>
									{#if
										!localesField.readonly &&
										(BUNDLED_SYSTEM_LOCALES as readonly string[]).filter(
											(code) => !((values[localesField.key] as string[]) || []).includes(code)
										).length > 0
									}
										<Button
											variant="primary"
											size="sm"
											type="button"
											onclick={() => {
												showLanguagePicker[localesField.key] = true;
												languageSearch[localesField.key] = '';
											}}
											aria-haspopup="dialog"
											aria-expanded={showLanguagePicker[localesField.key]}
											aria-controls="{localesField.key}-lang-picker"
											data-testid="settings-add-system-language"
											rounded
											class="font-medium"
										>
											<iconify-icon icon="mdi:plus" width="14"></iconify-icon>
											<span>{button_add()}</span>
										</Button>
									{/if}
								</div>
								<div class="relative">
									<div
										class="flex min-h-10 flex-wrap items-center gap-2 rounded border p-2 {errors[
											localesField.key
										]
											? 'border-error-500 bg-error-500/10 dark:bg-error-900/20'
											: 'border-(--admin-border-default) bg-surface-500/10 dark:bg-surface-700/40'}"
									>
										{#if (values[localesField.key] as string[])?.length > 0}
											{const locales = $derived(values[localesField.key] as string[])}
											{#each locales as langCode (langCode)}
												<Badge
													variant="tertiary"
													size="sm"
													class="group hover:brightness-110 dark:bg-primary-500 dark:text-surface-950 dark:hover:brightness-110"
												>
													<span class="text-xs font-medium">
														{displayLanguage(langCode)} ({langCode})
													</span>
													{#if getTextDirection(langCode) === 'rtl'}
														<span class="text-[9px] font-bold uppercase opacity-80">
															{setup_badge_rtl()}
														</span>
													{/if}
													{#if isCompiledSystemLocale(langCode)}
														<span class="text-[9px] font-bold uppercase opacity-80">
															{setup_badge_translated()}
														</span>
													{:else}
														<span class="text-[9px] font-bold uppercase opacity-80">
															{setup_badge_english_ui()}
														</span>
													{/if}
													{#if !localesField.readonly}
														<Button
															variant="transparent"
															size="sm"
															type="button"
															class="h-auto! min-w-0! -me-1 p-0.5! rounded-full hover:bg-surface-500/20"
															onclick={() => {
																const currentBase = values.BASE_LOCALE as string;
																removeLanguage(localesField.key, langCode as string);
																// Reset base if it was removed
																if (currentBase === langCode) {
																	const remaining = (values[localesField.key] as string[]) || [];
																	values.BASE_LOCALE = remaining[0] || 'en';
																}
															}}
															aria-label={settings_remove_language({ langCode })}
														>
															<iconify-icon icon="mdi:close" width="12"></iconify-icon>
														</Button>
													{/if}
												</Badge>
											{/each}
										{:else if localesField.placeholder}
											<span class="text-(--admin-text-muted) dark:text-surface-50 text-xs">
												{localesField.placeholder}
											</span>
										{/if}
									</div>

									<!-- Language Picker Dropdown -->
									{#if showLanguagePicker[localesField.key]}
										<div
											id="{localesField.key}-lang-picker"
											class="absolute inset-s-0 top-full z-20 mt-2 w-64 rounded border border-(--admin-border-default) bg-(--admin-bg-overlay) p-2 shadow-lg"
											role="dialog"
											aria-label={setup_label_system_languages()}
											tabindex="-1"
											onkeydown={(e) => {
												if (e.key === 'Escape') {
													showLanguagePicker[localesField.key] = false;
												}
												if (e.key === 'Enter') {
													e.preventDefault();
													const q = (languageSearch[localesField.key] || '').trim().toLowerCase();
													const match = iso6391.find(
														(lang: { code: string; name: string; native: string }) =>
															isCompiledSystemLocale(lang.code) &&
															(lang.code === q ||
																lang.name.toLowerCase() === q ||
																lang.native.toLowerCase() === q)
													);
													if (
														match &&
														!((values[localesField.key] as string[]) || []).includes(match.code)
													) {
														toggleLanguage(localesField.key, match.code);
														if (
															!(values[localesField.key] as string[])?.length ||
															!values.BASE_LOCALE
														) {
															values.BASE_LOCALE = match.code;
														}
														showLanguagePicker[localesField.key] = false;
													}
												}
											}}
										>
											<Input
												placeholder={setup_search_languages()}
												bind:value={languageSearch[localesField.key]}
												aria-label={settings_search_languages()}
												inputClass="text-xs py-1"
												class="mb-2"
											/>
											<div class="max-h-48 overflow-auto">
												{#each
													iso6391.filter((lang: { code: string; name: string; native: string }) => {
														const search = (languageSearch[localesField.key] || '').toLowerCase();
														const currentValues = (values[localesField.key] as string[]) || [];
														return (
															isCompiledSystemLocale(lang.code) &&
															!currentValues.includes(lang.code) &&
															(search === '' ||
																lang.name.toLowerCase().includes(search) ||
																lang.native.toLowerCase().includes(search) ||
																lang.code.toLowerCase().includes(search))
														);
													}) as lang (lang.code)
												}
													<Button
														variant="transparent"
														size="sm"
														type="button"
														class="h-auto! w-full justify-between rounded px-2! py-1! text-start text-xs! font-normal! hover:bg-tertiary-500/10 dark:bg-primary-500/10 dark:hover:bg-primary-500/20"
														onclick={() => {
															toggleLanguage(localesField.key, lang.code);
															showLanguagePicker[localesField.key] = false;
															if (
																!(values[localesField.key] as string[])?.length ||
																!values.BASE_LOCALE
															) {
																values.BASE_LOCALE = lang.code;
															}
														}}
													>
														<span>
															{lang.name} ({lang.code.toUpperCase()})
															<span class="text-(--admin-text-muted)">- {lang.native}</span>
														</span>
														{#if getTextDirection(lang.code) === 'rtl'}
															<span
																class="text-[9px] font-bold uppercase text-tertiary-500 dark:text-primary-500"
															>
																{setup_badge_rtl()}
															</span>
														{/if}
														<iconify-icon
															icon="mdi:plus-circle-outline"
															width="14"
															class="text-tertiary-500 dark:text-primary-500"
														></iconify-icon>
													</Button>
												{:else}
													<p class="px-1 py-2 text-center text-[11px] text-(--admin-text-muted)">
														{settings_no_matches()}
													</p>
												{/each}
											</div>
										</div>
									{/if}
								</div>
								{#if errors[localesField.key]}
									<div class="mt-1 text-xs text-error-500">{errors[localesField.key]}</div>
								{/if}
								<p class="mt-1 text-[10px] leading-relaxed text-(--admin-text-muted)">
									{setup_note_machine_translate()}
								</p>
								{#if localesField.placeholder}
									<p class="mt-1 text-[10px] text-(--admin-text-muted)">
										{settings_example()}
										{localesField.placeholder}
									</p>
								{/if}
							</div>
						{/if}
					</div>
				</div>
			{:else}
				<!-- Default Grid Layout for Other Groups -->
				<div class="grid grid-cols-1 gap-4 md:gap-6 md:grid-cols-2">
					{#each group.fields as field (field.key)}
						<div
							data-testid={`settings-field-${field.key}`}
							class="space-y-2 overflow-visible max-w-full {field.type === 'array' ||
							['security', 'language-multi', 'loglevel-multi', 'textarea'].includes(
								field.type as any
							)
								? 'md:col-span-2'
								: ''}"
						>
							<div class="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
								<div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
									<iconify-icon
										icon={getFieldIcon(field)}
										width="18"
										class="shrink-0 text-tertiary-500 dark:text-primary-500"
									></iconify-icon>
									<label
										for={field.key}
										class="text-sm font-semibold text-(--admin-text-body) md:text-base"
									>
										{field.label}
									</label>
									{#if field.required}
										<span class="text-error-500">*</span>
									{/if}
									<!-- The icon is the only tooltip trigger; the label text stays inert -->
									<SystemTooltip
										title={field.description ? `${field.description} (${field.key})` : field.key}
										positioning={{ placement: 'top' }}
									>
										<HelpIcon ariaLabel="Field information" />
									</SystemTooltip>
								</div>

								{#if field.type === 'boolean'}
									<Checkbox
										bind:checked={values[field.key] as boolean}
										required={field.required}
										error={errors[field.key]}
										onchange={(checked) => {
											errors[field.key] = '';

											if (field.key === 'SEASONS' && checked) {
												if (!values.SEASON_REGION) {
													const tz =
														(values.TIMEZONE as string) ||
														Intl.DateTimeFormat().resolvedOptions().timeZone ||
														'';
													values.SEASON_REGION = detectSeasonRegion(tz);
												}
											}
										}}
									/>
								{:else if field.type === 'language-multi' && !field.readonly}
									<Button
										variant="tertiary"
										size="sm"
										type="button"
										onclick={() => {
											showLanguagePicker[field.key] = true;
											languageSearch[field.key] = '';
										}}
										aria-haspopup="dialog"
										aria-expanded={showLanguagePicker[field.key]}
										aria-controls="{field.key}-lang-picker"
										rounded
										class="font-medium shrink-0"
									>
										<iconify-icon icon="mdi:plus" width="14"></iconify-icon>
										<span>{button_add()}</span>
									</Button>
								{:else if field.type === 'loglevel-multi' && !field.readonly}
									<Button
										variant="tertiary"
										size="sm"
										type="button"
										onclick={() => (showLogLevelPicker[field.key] = true)}
										aria-haspopup="dialog"
										aria-expanded={showLogLevelPicker[field.key]}
										aria-controls="{field.key}-loglevel-picker"
										rounded
										class="font-medium shrink-0"
									>
										<iconify-icon icon="mdi:plus" width="14"></iconify-icon>
										<span>{button_add()}</span>
									</Button>
								{/if}
							</div>

							<!-- Text Input -->
							{#if field.type === 'text'}
								<Input
									id={field.key}
									type={
										field.key.toLowerCase().includes('email') ||
										field.key === 'SMTP_USER' ||
										field.label.toLowerCase().includes('email')
											? 'email'
											: 'text'
									}
									bind:value={values[field.key] as string}
									placeholder={field.placeholder}
									required={field.required}
									disabled={field.readonly}
									oninput={() => {
										const next = values[field.key] as number;
										const outOfRange =
											typeof next === 'number' &&
											((field.min !== undefined && next < field.min) ||
												(field.max !== undefined && next > field.max));
										errors[field.key] = outOfRange ? (validateField(field, next) ?? '') : '';
									}}
									autocomplete="off"
									error={errors[field.key]}
								/>
								<!-- Number Input -->
							{:else if field.type === 'number'}
								<div class="flex items-center gap-2 max-w-full">
									<Input
										id={field.key}
										type="number"
										bind:value={values[field.key] as number}
										placeholder={field.placeholder}
										required={field.required}
										min={field.min}
										max={field.max}
										oninput={() => {
											const next = values[field.key] as number;
											const outOfRange =
												typeof next === 'number' &&
												((field.min !== undefined && next < field.min) ||
													(field.max !== undefined && next > field.max));
											errors[field.key] = outOfRange ? (validateField(field, next) ?? '') : '';
										}}
										error={errors[field.key]}
										class="flex-1"
									/>
									{#if field.unit}
										<span class="text-sm text-(--admin-text-muted) dark:text-surface-50 shrink-0">
											{field.unit}
											{#if typeof values[field.key] === 'number' && field.unit === 'seconds'}
												({formatDuration(values[field.key] as number)})
											{/if}
										</span>
									{/if}
								</div>
								<!-- Password Input -->
							{:else if field.type === 'security'}
								<Input
									id={field.key}
									type={showPassword[field.key] ? 'text' : 'password'}
									bind:value={values[field.key] as string}
									placeholder={field.sensitive ? '********' : field.placeholder}
									required={field.required}
									disabled={field.readonly}
									oninput={() => (errors[field.key] = '')}
									autocomplete="new-password"
									error={errors[field.key]}
								>
									{#snippet post()}
										{#if field.sensitive && field.readonly}
											<span class="text-xs text-(--admin-text-muted) italic pe-2">
												{settings_configured_in_env()}
											</span>
										{:else if !field.readonly}
											<Button
												variant="transparent"
												size="sm"
												type="button"
												class="size-8 min-w-0! p-0! shrink-0 items-center justify-center rounded text-surface-400 hover:text-surface-900 dark:hover:text-white hover:bg-surface-500/10 transition-colors"
												onclick={() => (showPassword[field.key] = !showPassword[field.key])}
												aria-label={showPassword[field.key] ? 'Hide password' : 'Show password'}
											>
												<iconify-icon
													icon={showPassword[field.key] ? 'mdi:eye-off' : 'mdi:eye'}
													width="18"
													class="opacity-80 hover:opacity-100"
												></iconify-icon>
											</Button>
										{/if}
									{/snippet}
								</Input>
								<!-- Select Input -->
							{:else if field.type === 'select' && field.options}
								<Select
									id={field.key}
									bind:value={values[field.key] as string}
									options={field.options.map((option) => ({
										value: String(option.value),
										label: option.label
									}))}
									placeholder={`Select ${field.label}...`}
									required={field.required}
									error={errors[field.key]}
									onchange={() => (errors[field.key] = '')}
								/>
								<!-- Array Input -->
							{:else if field.type === 'array'}
								<Input
									id={field.key}
									type="text"
									value={getArrayValue(field.key)}
									placeholder={field.placeholder}
									required={field.required}
									oninput={(e) => {
										handleArrayInput(field, e);
										errors[field.key] = '';
									}}
									error={errors[field.key]}
								/>
								<p class="mt-1 text-xs text-(--admin-text-muted) dark:text-surface-50">
									{settings_array_hint()}
								</p>
								<!-- Language Multi-Select -->
							{:else if field.type === 'language-multi'}
								<!-- Language Multi-Select (Styled like SystemConfig.svelte) -->
								<div class="relative">
									<div
										class="flex min-h-10 flex-wrap items-center gap-2 rounded border p-2 {errors[
											field.key
										]
											? 'border-error-500 bg-error-500/10 dark:bg-error-900/20'
											: 'border-(--admin-border-default) bg-surface-500/10 dark:bg-surface-700/40'}"
									>
										{#if (values[field.key] as string[])?.length > 0}
											{const languages = $derived(values[field.key] as string[])}
											{#each languages as langCode (langCode)}
												<Badge
													variant="tertiary"
													size="sm"
													class="group hover:brightness-110 dark:bg-primary-500 dark:text-surface-950 dark:hover:brightness-110"
												>
													<span class="text-xs font-medium">
														{displayLanguage(langCode)} ({langCode})
													</span>
													{#if !field.readonly}
														<Button
															variant="transparent"
															size="sm"
															type="button"
															class="h-auto! min-w-0! -me-1 p-0.5! rounded-full hover:bg-surface-500/20"
															onclick={() => removeLanguage(field.key, langCode as string)}
															aria-label={settings_remove_language({ langCode })}
														>
															<iconify-icon icon="mdi:close" width="12"></iconify-icon>
														</Button>
													{/if}
												</Badge>
											{/each}
										{:else if field.placeholder}
											<span class="text-(--admin-text-muted) dark:text-surface-50 text-xs">
												{field.placeholder}
											</span>
										{/if}
									</div>

									<!-- Language Picker Dropdown -->
									{#if showLanguagePicker[field.key]}
										<div
											id="{field.key}-lang-picker"
											class="absolute inset-s-0 top-full z-20 mt-2 w-64 rounded border border-(--admin-border-default) bg-(--admin-bg-overlay) p-2 shadow-lg"
											role="dialog"
											aria-label={settings_add_language_aria()}
											tabindex="-1"
										>
											<Input
												placeholder={setup_search_placeholder()}
												bind:value={languageSearch[field.key]}
												aria-label={settings_search_languages()}
												inputClass="text-xs py-1"
												class="mb-2"
											/>
											<div class="max-h-48 overflow-auto">
												{#each
													iso6391.filter((lang: { code: string; name: string; native: string }) => {
														const search = (languageSearch[field.key] || '').toLowerCase();
														const currentValues = (values[field.key] as string[]) || [];
														return (
															!currentValues.includes(lang.code) &&
															(search === '' ||
																lang.name.toLowerCase().includes(search) ||
																lang.native.toLowerCase().includes(search) ||
																lang.code.toLowerCase().includes(search))
														);
													}) as lang (lang.code)
												}
													<Button
														variant="transparent"
														size="sm"
														type="button"
														class="h-auto! w-full justify-between rounded px-2! py-1! text-start text-xs! font-normal! hover:bg-tertiary-500/10 dark:bg-primary-500/10 dark:hover:bg-primary-500/20"
														onclick={() => {
															toggleLanguage(field.key, lang.code);
															showLanguagePicker[field.key] = false;
														}}
													>
														<span>{lang.native} ({lang.code})</span>
														<iconify-icon
															icon="mdi:plus-circle-outline"
															width="14"
															class="text-tertiary-500 dark:text-primary-500"
														></iconify-icon>
													</Button>
												{:else}
													<p class="px-1 py-2 text-center text-[11px] text-(--admin-text-muted)">
														{settings_no_matches()}
													</p>
												{/each}
											</div>
										</div>
									{/if}
								</div>
								{#if field.placeholder && (values[field.key] as string[])?.length > 0}
									<p class="text-(--admin-text-muted) dark:text-surface-50 mt-1 text-[10px]">
										{settings_example()}
										{field.placeholder}
									</p>
								{/if}
								<!-- Log Level Multi-Select -->
							{:else if field.type === 'loglevel-multi'}
								<div class="relative">
									<div
										class="flex min-h-10 flex-wrap items-center gap-2 rounded border p-2 {errors[
											field.key
										]
											? 'border-error-500 bg-error-500/10 dark:bg-error-900/20'
											: 'border-(--admin-border-default) bg-surface-500/10 dark:bg-surface-700/40'}"
									>
										{#if (values[field.key] as LogLevel[])?.length > 0}
											{const levels = $derived(values[field.key] as LogLevel[])}
											{#each levels as level (level)}
												<Badge
													variant="tertiary"
													size="sm"
													class="group capitalize hover:brightness-110 dark:bg-primary-500 dark:text-surface-950 dark:hover:brightness-110"
												>
													<span class="text-xs font-medium">{level}</span>
													{#if !field.readonly}
														<Button
															variant="transparent"
															size="sm"
															type="button"
															class="h-auto! min-w-0! -me-1 p-0.5! rounded-full hover:bg-surface-500/20"
															onclick={() => removeLogLevel(field.key, level as LogLevel)}
															aria-label={settings_remove_log_level({ level })}
														>
															<iconify-icon icon="mdi:close" width="12"></iconify-icon>
														</Button>
													{/if}
												</Badge>
											{/each}
										{:else if field.placeholder}
											<span class="text-(--admin-text-muted) dark:text-surface-50 text-xs">
												{field.placeholder}
											</span>
										{/if}
									</div>

									<!-- Log Level Picker Dropdown -->
									{#if showLogLevelPicker[field.key]}
										<div
											id="{field.key}-loglevel-picker"
											class="absolute inset-s-0 top-full z-20 mt-2 w-64 rounded border border-(--admin-border-default) bg-(--admin-bg-overlay) p-2 shadow-lg"
											role="dialog"
											aria-label={settings_add_log_level()}
											tabindex="-1"
										>
											<div class="max-h-48 overflow-auto">
												{#each LOG_LEVELS as level (level)}
													{const currentValues = $derived((values[field.key] as LogLevel[]) || [])}
													{#if !currentValues.includes(level)}
														<Button
															variant="transparent"
															size="sm"
															type="button"
															class="h-auto! w-full justify-between rounded px-2! py-1! text-start text-xs! font-normal! capitalize hover:bg-tertiary-500/10 dark:bg-primary-500/10 dark:hover:bg-primary-500/20"
															onclick={() => {
																toggleLogLevel(field.key, level);
																showLogLevelPicker[field.key] = false;
															}}
														>
															<span>{level}</span>
															<iconify-icon
																icon="mdi:plus-circle-outline"
																width="14"
																class="text-tertiary-500 dark:text-primary-500"
															></iconify-icon>
														</Button>
													{/if}
												{/each}
											</div>
										</div>
									{/if}
								</div>
								{#if field.placeholder && (values[field.key] as LogLevel[])?.length > 0}
									<p class="text-(--admin-text-muted) dark:text-surface-50 mt-1 text-[10px]">
										{settings_example()}
										{field.placeholder}
									</p>
								{/if}
							{/if}

							<!-- Field Error -->
							{#if errors[field.key]}
								<p class="mt-1 text-sm text-error-500">{errors[field.key]}</p>
							{/if}
						</div>
					{/each}
				</div>
			{/if}

			{#if group.id === 'redis'}
				<div class="mt-6 pt-6 border-t border-(--admin-border-default) space-y-3">
					<div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
						<div>
							<h4 class="text-sm font-semibold flex items-center gap-1.5">
								<iconify-icon
									icon="mdi:connection"
									width="16"
									class="text-tertiary-500 dark:text-primary-500"
								></iconify-icon>
								<span>Verify Redis Reachability</span>
							</h4>
							<p class="text-xs text-(--admin-text-muted) max-w-xl mt-0.5">
								Performs a live PING against the configured Redis host and port to confirm network
								connectivity and credentials before rebooting.
							</p>
						</div>
						<Button
							variant="tertiary"
							type="button"
							disabled={testingRedis}
							onclick={runRedisTest}
							class="shrink-0 items-center justify-center gap-1.5"
						>
							<iconify-icon
								icon="mdi:swap-horizontal-bold"
								width="16"
								class={testingRedis ? 'animate-spin' : ''}
							></iconify-icon>
							<span>{testingRedis ? 'Testing Connection...' : 'Test Redis Connection'}</span>
						</Button>
					</div>
					{#if redisTestResult}
						<div
							class="rounded border p-3 text-xs {redisTestResult.success
								? 'border-success-500/30 bg-success-500/10 text-success-500'
								: 'border-error-500/30 bg-error-500/10 text-error-500'}"
						>
							<p class="font-semibold">
								{redisTestResult.success
									? '✅ Redis Connected Successfully!'
									: '❌ Connection Failed'}
							</p>
							{#if redisTestResult.latencyMs}
								<p class="mt-0.5 opacity-80">Latency: {redisTestResult.latencyMs}ms</p>
							{/if}
							{#if redisTestResult.error}
								<p class="mt-0.5 opacity-90">{redisTestResult.error}</p>
							{/if}
						</div>
					{/if}
				</div>
			{/if}

			<!-- Local Group Actions -->
			<div
				class={
					children || !stickyBarEnabled ? 'mt-4 border-t border-(--admin-border-default) pt-6' : ''
				}
			>
				<!-- Children slot (e.g. Repair Cache) rendered outside StickyActions to avoid double-render in global sticky bar -->
				{#if children}
					<div
						class="flex flex-col sm:flex-row items-center gap-2 w-full sm:w-auto {stickyBarEnabled
							? ''
							: 'mb-3'}"
					>
						{@render children()}
					</div>
				{/if}

				<StickyActions>
					<div class="flex w-full items-center justify-center gap-2 sm:justify-between">
						<div class="flex items-center gap-1.5 sm:gap-2">
							<Button
								variant="ghost"
								type="button"
								disabled={saving || !hasUnsavedChanges}
								data-testid="settings-group-discard"
								onclick={discardChanges}
								class="size-9 min-w-0! shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded p-0! text-sm font-medium sm:h-9 sm:w-auto sm:px-3"
							>
								<iconify-icon icon="mdi:undo" width="16"></iconify-icon>
								<span class="hidden sm:inline">{settings_discard()}</span>
							</Button>

							<Button
								variant="ghost"
								type="button"
								disabled={loading || saving}
								data-testid="settings-group-reset"
								onclick={resetToDefaults}
								aria-label={settings_reset_defaults()}
								title={settings_reset_defaults()}
								class="size-9 min-w-0! shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded p-0! text-sm font-medium sm:h-9 sm:w-auto sm:px-3"
							>
								<iconify-icon icon="mdi:restore" width="16"></iconify-icon>
								<span class="hidden sm:inline">{settings_reset_defaults()}</span>
							</Button>

							<!-- Secondary import/export: icon-only so the bar cannot clip labels -->
							<Button
								variant="surface"
								type="button"
								onclick={exportGroup}
								disabled={loading}
								aria-label={settings_export_group_json()}
								title={settings_export_group_json()}
								data-testid="settings-group-export"
								class="size-9 min-w-0! shrink-0 items-center justify-center p-0!"
							>
								<iconify-icon icon="mdi:export" width="16"></iconify-icon>
							</Button>

							<input
								bind:this={importInputEl}
								type="file"
								accept="application/json,.json"
								class="sr-only"
								id="settings-group-import-input"
								name="settings-group-import"
								aria-label={settings_import_group_json_file()}
								title={settings_import_group_json_file()}
								data-testid="settings-group-import-input"
								onchange={handleImportFile}
							/>
							<Button
								variant="surface"
								type="button"
								disabled={loading || saving}
								data-testid="settings-group-import"
								onclick={() => importInputEl?.click()}
								aria-label={settings_import_json()}
								title={settings_import_json()}
								class="size-9 min-w-0! shrink-0 items-center justify-center p-0!"
							>
								<iconify-icon icon="mdi:import" width="16"></iconify-icon>
							</Button>
						</div>

						<!-- System Status (decorative; hidden where it would crowd the bar) -->
						<div
							class="hidden flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-center xl:flex"
						>
							<div class="flex items-center gap-1.5 shrink-0">
								<span class="text-2xl text-tertiary-500 dark:text-primary-500 leading-none">●</span>
								<span class="font-semibold text-tertiary-500 dark:text-primary-500">
									{settings_system_operational()}
								</span>
							</div>
							<span class="hidden sm:inline text-surface-500/40">|</span>
							<div class="flex items-center gap-1 shrink-0">
								<span class="text-(--admin-text-muted) dark:text-surface-50">
									{settings_status_settings()}
								</span>
								<span class="font-semibold text-tertiary-500 dark:text-primary-500">
									{settings_status_loaded()}
								</span>
							</div>
							<span class="hidden sm:inline text-surface-500/40">|</span>
							<div class="flex items-center gap-1 shrink-0">
								<span class="text-(--admin-text-muted) dark:text-surface-50">
									{settings_status_fields()}
								</span>
								<span class="font-semibold text-tertiary-500 dark:text-primary-500">
									{group.fields?.length ?? 0}
								</span>
							</div>
							<span class="hidden sm:inline text-surface-500/40">|</span>
							<div class="flex items-center gap-1 shrink-0">
								<span class="text-(--admin-text-muted) dark:text-surface-50">
									{settings_status_environment()}
								</span>
								<span class="font-semibold text-tertiary-500 dark:text-primary-500">
									{settings_status_dynamic()}
								</span>
							</div>
						</div>

						<Button
							variant="primary"
							type="submit"
							form="settings-group-form"
							disabled={saving || !hasUnsavedChanges || !group.fields?.length || hasInvalidField}
							data-testid="settings-group-save"
							class="shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded px-4 py-2 text-sm font-semibold"
						>
							{#if saving}
								<iconify-icon icon="mdi:loading" width="18" class="animate-spin"></iconify-icon>
								<span>{common_saving()}</span>
							{:else}
								<iconify-icon icon="mdi:content-save" width="18"></iconify-icon>
								<span>{hasUnsavedChanges ? 'Save Changes' : 'Saved'}</span>
							{/if}
						</Button>
					</div>
				</StickyActions>
			</div>
		</form>
	</div>
</div>
