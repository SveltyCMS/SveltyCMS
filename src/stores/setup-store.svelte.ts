/**
 * @file src/stores/setup-store.svelte.ts
 * @description Enterprise-grade Service Store for setup wizard
 *
 * ARCHITECTURE: Service Store Pattern
 * - State management (wizard data, validation, errors)
 * - Business logic (validation rules)
 * - API integration (database test, seed, complete)
 * - Loading states (isLoading, isSubmitting)
 * - Error handling (centralized error messages)
 *
 * BENEFITS:
 * - Single source of truth for all setup logic
 * - Testable business logic separate from UI
 * - Consistent error handling across all API calls
 * - Simplified components (pure UI, no fetch calls)
 */

import { initPublicEnv } from "@src/stores/global-settings.svelte";
import { dbConfigSchema, setupAdminSchema, systemSettingsSchema } from "@utils/schemas";
import { logger } from "@utils/logger";
import { toast } from "@src/stores/toast.svelte.ts";
import { safeParse } from "valibot";
// Static import: +page.svelte already pulls setup.remote into the setup chunk,
// so the previous dynamic imports could never move it into a separate chunk.
import {
  completeSetup as completeSetupRemote,
  probeRedis as probeRemote,
  seedDatabase as seedDbRemote,
  testDatabaseConnection as testDbRemote,
  testRedisConnection as testRedisRemote,
} from "../routes/setup/setup.remote";

// --- Types ---
export type SupportedDbType = "mongodb" | "mongodb+srv" | "postgresql" | "mariadb" | "sqlite" | "";
export type ValidationErrors = Record<string, string>;

export interface PasswordRequirements {
  length: boolean;
  letter: boolean;
  match: boolean;
  number: boolean;
  special: boolean;
}

export interface DbConfig {
  host: string;
  name: string;
  password: string;
  port: string;
  type: SupportedDbType;
  user: string;
  replicaUrls: string[]; // Read Replicas
}
export interface AdminUser {
  confirmPassword: string;
  email: string;
  password: string;
  username: string;
}
export interface SystemSettings {
  contentLanguages: string[];
  defaultContentLanguage: string;
  defaultSystemLanguage: string;
  demoMode: boolean;
  hostProd: string;
  mediaFolder: string;
  mediaStorageType: "local" | "s3" | "r2" | "cloudinary";
  multiTenant: boolean;
  themePreset?: import("@src/themes/preset-catalog").BuiltinThemePresetId;
  passwordMinLength: number;
  preset: string | null;
  redisHost: string;
  redisPassword?: string;
  redisPort: string;
  siteName: string;
  systemLanguages: string[];
  timezone: string;
  homeCountry: string;
  currency: string;
  pricesIncludeTax: boolean;
  storeLanguage: "de" | "en";
  taxRate: string;
  reducedRate: string;
  useRedis: boolean;
  // Cloudflare CDN
  cfApiToken: string;
  cfZoneId: string;
  cfPurgeMode: "tags" | "all";
}
export interface EmailSettings {
  skipWelcomeEmail: boolean;
  smtpConfigured: boolean;
  host: string;
  port: string;
  user: string;
  password: string;
  from: string;
  secure: boolean;
}

// --- API Response Types ---
export interface DatabaseTestResult {
  classification?: string;
  canOverwrite?: boolean;
  dbDoesNotExist?: boolean;
  details?: unknown;
  error?: string;
  hint?: string;
  latencyMs?: number;
  message?: string;
  success: boolean;
  userFriendly?: string;
  /** Probe target does not exist / is empty yet — setup will create it on Next. */
  willCreate?: boolean;
}

export interface SetupCompleteResponse {
  error?: string;
  loggedIn?: boolean;
  redirectPath?: string;
  success: boolean;
}

export interface SeedDatabaseResponse {
  error?: string;
  code?: string;
  success: boolean;
}

/**
 * Legacy wizard default for the production URL. Treated as "not configured" so
 * a request origin can replace it without ever clobbering a user-entered value.
 */
const LEGACY_DEFAULT_HOST_PROD = "https://localhost:5173";

/** Normalize a request origin to a scheme://host[:port] value (no path/trailing slash). */
function normalizeSetupOrigin(origin: string | null | undefined): string | null {
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

// --- Initial State Factories (fresh arrays/objects so resets never alias) ---
function createInitialDbConfig(): DbConfig {
  return {
    type: "sqlite",
    host: "config/database",
    port: "",
    name: "sveltycms.db",
    user: "",
    password: "",
    replicaUrls: [],
  };
}

function createInitialAdminUser(): AdminUser {
  return {
    username: "",
    email: "",
    password: "",
    confirmPassword: "",
  };
}

function createInitialSystemSettings(): SystemSettings {
  return {
    siteName: "SveltyCMS",
    // Replaced from the request origin on wizard entry (see seedHostProdFromOrigin).
    hostProd: LEGACY_DEFAULT_HOST_PROD,
    defaultSystemLanguage: "en",
    systemLanguages: ["en", "de"], // Will be populated from DB after seeding (reads from settings.json)
    defaultContentLanguage: "en",
    contentLanguages: ["en", "de"], // Will be populated from DB after seeding (reads from settings.json)
    mediaStorageType: "local",
    mediaFolder: "./mediaFolder",
    preset: "website",
    homeCountry: "DE",
    currency: "EUR",
    pricesIncludeTax: true,
    storeLanguage: "de",
    taxRate: "19",
    reducedRate: "7",
    passwordMinLength: 8,
    timezone: "UTC",
    useRedis: false,
    redisHost: "localhost",
    redisPort: "6379",
    redisPassword: "",
    multiTenant: false,
    demoMode: false,
    themePreset: "default",
    cfApiToken: "",
    cfZoneId: "",
    cfPurgeMode: "tags",
  };
}

function createInitialEmailSettings(): EmailSettings {
  return {
    smtpConfigured: false,
    skipWelcomeEmail: true,
    host: "",
    port: "587",
    user: "",
    password: "",
    from: "",
    secure: false,
  };
}

function createInitialStepErrors(): Record<number, string[]> {
  return {
    0: [], // Database config errors
    1: [], // Admin user errors
    2: [], // System settings errors
    3: [], // Email (no validation errors expected)
    4: [], // Complete (no validation errors expected)
  };
}

// --- Persistence Keys ---
const KEY_PREFIX = "setupWizard:";
const KEYS = {
  db: `${KEY_PREFIX}dbConfig`,
  admin: `${KEY_PREFIX}adminUser`,
  system: `${KEY_PREFIX}systemSettings`,
  email: `${KEY_PREFIX}emailSettings`,
  step: `${KEY_PREFIX}currentStep`,
  highestStep: `${KEY_PREFIX}highestStep`,
  dbTest: `${KEY_PREFIX}dbTestPassed`,
} as const;

/** Session flag set by the wizard entry page; cleared once setup completes. */
const SETUP_SESSION_KEY = "sveltycms_setup_active";

/**
 * Credentials never leave memory. The wizard persists the admin step to
 * `localStorage` so a reload does not lose the chosen username/email, and a
 * previous version serialised the whole object — including `password` and
 * `confirmPassword` — which left a plaintext admin password in browser storage.
 *
 * Pure and non-mutating so the regression is testable without a storage stub:
 * the caller keeps its in-memory credentials, the snapshot has neither key.
 */
export function stripAdminCredentials(admin: AdminUser): Partial<AdminUser> {
  const persisted: Partial<AdminUser> = { ...admin };
  delete persisted.password;
  delete persisted.confirmPassword;
  return persisted;
}

const MAX_ERROR_BODY_LEN = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readHttpStatus(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) {
    return value;
  }
  return undefined;
}

/** Extract a human-readable message from JSON `{ message, error }` or plain text. */
function parseErrorBodyText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const direct =
          (typeof parsed.message === "string" && parsed.message.trim()) ||
          (typeof parsed.error === "string" && parsed.error.trim()) ||
          (isRecord(parsed.error) &&
            typeof parsed.error.message === "string" &&
            parsed.error.message.trim());
        if (direct) return direct;
      }
    } catch {
      // catch-allow: non-JSON text beginning with { or [ falls through to plain-text handling
    }
  }

  // Avoid dumping raw HTML error documents into a toast.
  if (/^<!doctype\s+html|^<html[\s>]/i.test(trimmed)) {
    return "";
  }

  return trimmed.length > MAX_ERROR_BODY_LEN
    ? `${trimmed.slice(0, MAX_ERROR_BODY_LEN - 1)}…`
    : trimmed;
}

function formatWithStatus(message: string, status?: number): string {
  const clean = message.trim();
  if (!status) return clean;
  if (!clean) return `Server returned HTTP ${status}`;
  return clean.includes(String(status)) ? clean : `${clean} (HTTP ${status})`;
}

/**
 * Extract an actionable server error message + HTTP status from SvelteKit
 * `HttpError` / `HandledHttpError` (which do NOT extend `Error`), standard
 * `Error`s, JSON error strings, or plain error records.
 */
function extractSetupErrorMessage(err: unknown, fallback = "An unknown error occurred."): string {
  if (typeof err === "string") {
    return parseErrorBodyText(err) || fallback;
  }

  if (err instanceof Error) {
    const status = readHttpStatus((err as { status?: unknown }).status);
    const body = (err as { body?: unknown }).body;
    const fromBody =
      typeof body === "string"
        ? parseErrorBodyText(body)
        : isRecord(body)
          ? (typeof body.message === "string" && body.message.trim()) ||
            (typeof body.error === "string" && body.error.trim()) ||
            (isRecord(body.error) &&
              typeof body.error.message === "string" &&
              body.error.message.trim()) ||
            ""
          : "";
    const msg = fromBody || parseErrorBodyText(err.message);
    return formatWithStatus(msg, status) || fallback;
  }

  if (isRecord(err)) {
    const body = err.body;
    const status =
      readHttpStatus(err.status) ?? (isRecord(body) ? readHttpStatus(body.status) : undefined);

    let msg = "";
    if (typeof body === "string") {
      msg = parseErrorBodyText(body);
    } else if (isRecord(body)) {
      msg =
        (typeof body.message === "string" && parseErrorBodyText(body.message)) ||
        (typeof body.error === "string" && parseErrorBodyText(body.error)) ||
        (isRecord(body.error) &&
          typeof body.error.message === "string" &&
          parseErrorBodyText(body.error.message)) ||
        "";
    }

    if (!msg && typeof err.message === "string") {
      msg = parseErrorBodyText(err.message);
    }
    if (!msg && typeof err.error === "string") {
      msg = parseErrorBodyText(err.error);
    }
    if (!msg && isRecord(err.error) && typeof err.error.message === "string") {
      msg = parseErrorBodyText(err.error.message);
    }
    if (!msg && typeof err.statusText === "string") {
      msg = err.statusText.trim();
    }

    return formatWithStatus(msg, status) || fallback;
  }

  return fallback;
}

/**
 * Resolve an error — including raw non-2xx `Response` objects with JSON
 * `{ message, error }` or plain-text bodies — into a user-facing message.
 */
async function resolveSetupErrorMessage(
  err: unknown,
  fallback = "An unknown error occurred.",
): Promise<string> {
  if (typeof Response !== "undefined" && err instanceof Response) {
    const status = readHttpStatus(err.status);
    let bodyMessage = "";
    try {
      const text = await err.text();
      bodyMessage = parseErrorBodyText(text);
    } catch {
      // catch-allow: unreadable response body falls back to statusText/status code
    }
    const msg = bodyMessage || err.statusText?.trim() || "";
    return formatWithStatus(msg, status) || fallback;
  }
  return extractSetupErrorMessage(err, fallback);
}

// --- Storage Utility ---
function getStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    // Test and return localStorage
    localStorage.setItem("__test", "1");
    localStorage.removeItem("__test");
    return localStorage;
  } catch {
    logger.warn(
      "localStorage is not available. Setup state will not be persisted across sessions.",
    );
    return null; // Don't fall back to sessionStorage, it's better to be explicit.
  }
}

// --- Store Implementation ---
function createSetupStore() {
  const storage = getStorage();
  let isLoaded = false;
  /** Guards setupPersistence() so repeated arming cannot stack effect writers. */
  let persistenceArmed = false;
  /** Set once setup finishes so the writer stops re-creating the purged keys. */
  let persistenceSuspended = false;

  const wizard = $state({
    dbConfig: createInitialDbConfig(),
    adminUser: createInitialAdminUser(),
    systemSettings: createInitialSystemSettings(),
    emailSettings: createInitialEmailSettings(),
    currentStep: 0,
    highestStepReached: 0,
    dbTestPassed: false,
    // Validation state
    validationErrors: {} as ValidationErrors,
    stepErrors: createInitialStepErrors(),
    // API Loading states
    isLoading: false,
    isSubmitting: false,
    // UI state for database test
    lastDbTestResult: null as DatabaseTestResult | null,
    lastTestFingerprint: null as string | null,
    errorMessage: "",
    successMessage: "",
    showDbDetails: false,
    // Seeding status
    isSeeding: false,
    seedingProgress: 0,
    seedingError: null as string | null,
    // Redis test state
    isTestingRedis: false,
    redisErrorMessage: "",
    redisTestPassed: false,
    lastRedisTestResult: null as DatabaseTestResult | null,
    redisAvailable: false,
  });

  // --- Validation Logic ---
  const validationMap: Record<
    number,
    {
      schema: typeof dbConfigSchema | typeof setupAdminSchema | typeof systemSettingsSchema;
      data: () => object;
    }
  > = {
    0: { schema: dbConfigSchema, data: () => wizard.dbConfig },
    1: { schema: setupAdminSchema, data: () => wizard.adminUser },
    // Step 2 (Project Blueprint) has no schema — preset/market fields stay optional.
    3: { schema: systemSettingsSchema, data: () => wizard.systemSettings },
    // Steps 4 (Email) and 5 (Review) have no validation, so they are omitted
  };

  function validateStep(step: number, mutateErrors = true): boolean {
    const validationEntry = validationMap[step];

    // If no entry, the step is valid (e.g., Email or Review)
    if (!validationEntry) {
      if (mutateErrors) {
        // Ensure the step index exists before assigning
        if (step in wizard.stepErrors) {
          wizard.stepErrors[step] = [];
        }
      }
      return true;
    }

    const { schema, data: getData } = validationEntry;
    const data = getData();
    const result = safeParse(schema, data);

    // Pure check path (used by $derived guards): skip cloning errors or formatting messages.
    if (!mutateErrors) {
      return result.success;
    }

    // Get a fresh copy of current errors and clear only the fields being validated
    const currentErrors = { ...wizard.validationErrors };
    for (const key of Object.keys(data)) {
      delete currentErrors[key];
    }

    if (result.success) {
      if (step in wizard.stepErrors) {
        wizard.stepErrors[step] = [];
      }
      wizard.validationErrors = currentErrors;
      return true;
    }

    // Handle validation failure
    const newErrors: ValidationErrors = {};
    const errorMessages: string[] = [];

    for (const issue of result.issues) {
      const path = issue.path?.[0]?.key as string;
      if (path) {
        newErrors[path] = issue.message;
        errorMessages.push(`${path}: ${issue.message}`);
      }
    }

    // Merge the new errors with the (now-cleared) existing errors
    wizard.validationErrors = { ...currentErrors, ...newErrors };
    if (step in wizard.stepErrors) {
      wizard.stepErrors[step] = errorMessages;
    }

    return false;
  }

  function persistKey(key: string, value: string): void {
    if (!isLoaded || persistenceSuspended || !storage) return;
    try {
      storage.setItem(key, value);
    } catch (e) {
      logger.error("Failed to persist setup state:", e);
    }
  }

  // Function to setup persistence effect - will be called from component
  //
  // `$effect()` can only be created while an effect root is active. This function is
  // armed from the wizard's `onMount` continuation (after `await applyScaffoldHints()`
  // in src/routes/setup/+page.svelte), i.e. with neither an effect nor a reaction
  // active, so the former bare `$effect` threw `effect_orphan`
  // (https://svelte.dev/e/effect_orphan) on every visit: the writer never installed
  // and the exception escaped as an uncaught pageerror.
  // `$effect.root()` owns the effects independently of the caller's context (same
  // pattern as src/stores/ui-store.svelte.ts). Each slice owns its own effect so
  // typing in one form field (or in admin password fields, which are never persisted)
  // does not re-serialize all 7 localStorage keys on every keystroke.
  function setupPersistence() {
    if (persistenceArmed) {
      return; // idempotent — re-entering the wizard must not stack writers
    }
    persistenceArmed = true;

    $effect.root(() => {
      $effect(() => {
        persistKey(KEYS.db, JSON.stringify(wizard.dbConfig));
      });
      $effect(() => {
        // Credentials never leave memory: track only non-secret admin fields so
        // password keystrokes do not trigger storage writes at all.
        const persistedAdmin = stripAdminCredentials({
          username: wizard.adminUser.username,
          email: wizard.adminUser.email,
          password: "",
          confirmPassword: "",
        });
        persistKey(KEYS.admin, JSON.stringify(persistedAdmin));
      });
      $effect(() => {
        persistKey(KEYS.system, JSON.stringify(wizard.systemSettings));
      });
      $effect(() => {
        persistKey(KEYS.email, JSON.stringify(wizard.emailSettings));
      });
      $effect(() => {
        persistKey(KEYS.step, String(wizard.currentStep));
      });
      $effect(() => {
        persistKey(KEYS.highestStep, String(wizard.highestStepReached));
      });
      $effect(() => {
        persistKey(KEYS.dbTest, String(wizard.dbTestPassed));
      });
    });
  }

  // --- Derived State ---
  const step1Valid = $derived(validateStep(1, false));
  const step3Valid = $derived(validateStep(3, false));

  const stepCompleted = $derived.by<boolean[]>(() => [
    wizard.dbTestPassed || wizard.highestStepReached > 0,
    wizard.highestStepReached > 1 && step1Valid,
    wizard.highestStepReached > 2, // Project Blueprint is always valid
    wizard.highestStepReached > 3 && step3Valid,
    wizard.highestStepReached > 4, // Email is optional, always considered complete
    false,
  ]);

  const stepClickable = $derived.by<boolean[]>(() => [
    true, // Step 0 (Database) is always clickable
    wizard.highestStepReached >= 1, // Step 1 (Admin) is clickable if we've reached it
    wizard.highestStepReached >= 2, // Step 2 (Project) is clickable if we've reached it
    wizard.highestStepReached >= 3, // Step 3 (System) is clickable if we've reached it
    wizard.highestStepReached >= 4, // Step 4 (Email) is clickable if we've reached it
    wizard.highestStepReached >= 5, // Step 5 (Complete) is clickable if we've reached it
  ]);

  const canProceed = $derived.by<boolean>(() => {
    if (wizard.currentStep === 0) {
      // Enforce Redis test when caching is enabled on the Database step.
      return wizard.dbTestPassed && (!wizard.systemSettings.useRedis || wizard.redisTestPassed);
    }
    if (wizard.currentStep === 1) {
      return step1Valid;
    }
    if (wizard.currentStep === 2) {
      return true; // Project Blueprint is always valid
    }
    if (wizard.currentStep === 3) {
      return step3Valid;
    }
    if (wizard.currentStep === 4) {
      return true; // Email step is optional, always can proceed
    }
    if (wizard.currentStep === 5) {
      return !wizard.isSeeding; // Block completion if still seeding
    }
    return false;
  });

  // Password requirements checker for admin password
  const passwordRequirements = $derived.by(() => ({
    length: wizard.adminUser.password.length >= 12,
    letter: /[a-zA-Z]/.test(wizard.adminUser.password),
    number: /[0-9]/.test(wizard.adminUser.password),
    special: /[!@#$%^&*()_+\-=[\]{};':"\\|,.<>?]/.test(wizard.adminUser.password),
    match:
      wizard.adminUser.password === wizard.adminUser.confirmPassword &&
      wizard.adminUser.password !== "",
  }));

  // DB config fingerprint for change detection
  const dbConfigFingerprint = $derived.by<string>(() => JSON.stringify(wizard.dbConfig));
  const dbConfigChangedSinceTest = $derived.by<boolean>(
    () => wizard.lastTestFingerprint !== null && wizard.lastTestFingerprint !== dbConfigFingerprint,
  );

  // --- API METHODS (Remote Functions / Server Functions) ---

  /**
   * Test database connection - Uses SvelteKit Form Actions
   * @param createIfMissing - If true, attempt to create the database if it doesn't exist
   * @param allowOverwrite - If true, attempt to drop conflicting database (case mismatch)
   * @returns Promise<boolean> - true if connection successful
   */
  async function testDatabaseConnection(
    createIfMissing = false,
    allowOverwrite = false,
  ): Promise<boolean> {
    // Validate before testing
    if (!validateStep(0, true)) {
      wizard.errorMessage = "Please fill in all required fields before testing.";
      wizard.lastDbTestResult = {
        success: false,
        error: "Client-side validation failed.",
      };
      wizard.showDbDetails = true;
      return false;
    }

    wizard.isLoading = true;
    wizard.errorMessage = "";
    wizard.successMessage = "";
    wizard.lastDbTestResult = null;

    try {
      const data = await testDbRemote({
        configData: { ...wizard.dbConfig },
        createIfMissing,
        allowOverwrite,
        // Once a test succeeded for this exact config the wizard owns the DB (the
        // test creates the system tables and auto-seeds) — skip the "not empty"
        // guard on re-tests so the button doesn't fail against our own database.
        ownsDatabase: wizard.dbTestPassed && !dbConfigChangedSinceTest,
      });
      wizard.lastDbTestResult = data;
      const result: DatabaseTestResult = data;

      if (result.success) {
        wizard.successMessage = result.message || "Connection successful!";
        wizard.dbTestPassed = true;
        wizard.lastTestFingerprint = dbConfigFingerprint;
        wizard.errorMessage = "";
        wizard.showDbDetails = false;
        wizard.validationErrors = {};

        // The probe is read-only by contract: creating the DB file/tables,
        // writing config/private.ts and seeding system data is deferred to the
        // explicit Next step (see `seedDatabase()` in +page.svelte).
        return true;
      }
      wizard.errorMessage = result.error || "Database connection failed.";
      wizard.dbTestPassed = false;
      wizard.successMessage = "";
      // A success fingerprint from an earlier config would mark the config as
      // "changed since test" and hide the banner this failure needs to show.
      wizard.lastTestFingerprint = null;
      wizard.showDbDetails = true;

      // Map server-side validation errors back to the UI
      const details = result.details;
      if (details && Array.isArray(details)) {
        const newErrors: Record<string, string> = {};
        for (const issue of details) {
          const path = issue.path?.[0]?.key as string;
          if (path) {
            newErrors[path] = issue.message;
          }
        }
        wizard.validationErrors = {
          ...wizard.validationErrors,
          ...newErrors,
        };
      }
      return false;
    } catch (e) {
      const errorMsg = await resolveSetupErrorMessage(e, "A server error occurred.");
      wizard.errorMessage = `Error: ${errorMsg}`;
      // The database step renders its result banner from lastDbTestResult: left
      // null, a thrown remote error (403 setup already complete, missing setup
      // token, network) made the Test button look dead — "nothing happens".
      wizard.lastDbTestResult = { success: false, error: errorMsg };
      wizard.dbTestPassed = false;
      wizard.successMessage = "";
      wizard.lastTestFingerprint = null;
      wizard.showDbDetails = true;
      logger.error("Error during database test server function:", e);
      return false;
    } finally {
      wizard.isLoading = false;
    }
  }

  /**
   * Seed database with initial data
   * @returns Promise<boolean> - true if seeding successful
   */
  async function seedDatabase(): Promise<boolean> {
    if (!wizard.dbTestPassed) {
      logger.warn("Cannot seed database: connection not tested");
      wizard.errorMessage = "Cannot seed the database: the connection has not been tested yet.";
      return false;
    }

    wizard.isLoading = true;

    try {
      const data = await seedDbRemote({
        configData: { ...wizard.dbConfig },
        systemData: { ...wizard.systemSettings },
      });

      if (data.success) {
        logger.debug("✅ Database initialization started");

        // The seeding is now parallelized on backend, no polling needed
        wizard.isSeeding = false;
        wizard.seedingProgress = 100;

        return true;
      }
      logger.warn("⚠️  Database initialization had issues:", data.error);
      const code = "code" in data ? data.code : undefined;
      wizard.errorMessage = data.error || "Seeding failed.";
      toast.error(data.error || "Seeding failed.", {
        duration: code === "SETUP_ALREADY_COMPLETE" ? 8000 : 4000,
      });
      return false;
    } catch (error) {
      const errorMsg = await resolveSetupErrorMessage(error, "Database seeding failed.");
      wizard.errorMessage = errorMsg;
      toast.error(errorMsg, { duration: 5000 });
      logger.warn("⚠️  Error during database initialization server function:", error);
      return false;
    } finally {
      wizard.isLoading = false;
    }
  }

  /**
   * Complete setup process
   * @param onSuccess - Optional callback to run on successful completion
   * @returns Promise<boolean> - true if setup completed successfully
   */
  async function completeSetup(onSuccess?: (redirectPath: string) => void): Promise<boolean> {
    logger.debug("[SetupStore] completeSetup starting...");
    if (wizard.isSubmitting) {
      logger.debug("[SetupStore] Already submitting, skipping");
      return false;
    }

    // Final validation of all steps
    const step0Valid = validateStep(0, true);
    const step1Valid = validateStep(1, true);
    const systemValid = validateStep(3, true);

    if (!(step0Valid && step1Valid && systemValid)) {
      wizard.errorMessage = "Please fix validation errors before completing setup.";
      toast.error("Please fix validation errors before completing setup.");

      // Navigate to first invalid step
      if (!step0Valid) {
        wizard.currentStep = 0;
      } else if (!step1Valid) {
        wizard.currentStep = 1;
      } else if (!systemValid) {
        wizard.currentStep = 3;
      }
      return false;
    }

    wizard.isSubmitting = true;
    wizard.isLoading = true;
    wizard.errorMessage = "";

    // SQLite is file-based: any leftover credentials from a previous engine must not be sent.
    const isSqliteEngine = wizard.dbConfig.type === "sqlite";

    try {
      logger.debug("[SetupStore] Calling completeSetup remote function...");
      const data = await completeSetupRemote({
        database: isSqliteEngine
          ? { ...wizard.dbConfig, user: "", password: "" }
          : { ...wizard.dbConfig },
        admin: wizard.adminUser,
        system: {
          ...wizard.systemSettings,
          preset: wizard.systemSettings.preset || "website",
          cfPurgeMode: wizard.systemSettings.cfPurgeMode || "tags",
        },
        emailSettings: {
          ...wizard.emailSettings,
          skipWelcomeEmail: wizard.emailSettings.skipWelcomeEmail,
        },
      });

      if (!data.success) {
        const errorMsg = data.error || "Failed to finalize setup.";
        toast.error(errorMsg, { duration: 5000 });
        wizard.errorMessage = errorMsg;
        return false;
      }

      // Update the public settings store instantly for near-zero delay
      if (data.publicSettings) {
        logger.debug("[SetupStore] Initializing public environment...");
        initPublicEnv(data.publicSettings as unknown as Parameters<typeof initPublicEnv>[0]);
      }

      // Success!
      logger.info("Setup completed successfully", {
        username: wizard.adminUser.username,
        email: wizard.adminUser.email,
      });

      toast.success("Setup complete! Redirecting...", { duration: 2000 });
      logger.info("Toast triggered for setup completion");

      // Use flash message for seamless transition to the dashboard
      if (typeof window !== "undefined") {
        sessionStorage.setItem(
          "flashMessage",
          JSON.stringify({
            type: "success",
            title: "Welcome", // Changed title to differentiate
            description: "Welcome to SveltyCMS! 🎉",
            duration: 3000,
          }),
        );
        logger.debug("[SetupStore] Flash message set in sessionStorage");
      }

      // Wizard state must not survive a successful setup: purge secrets + resume data.
      purgePersistedWizardState();
      clear();

      // Clear store state locally — prefer server redirectPath; never fall back to
      // collectionbuilder (cold-boot 500). /login is always valid with a session.
      const targetPath = (data as SetupCompleteResponse).redirectPath || "/login";

      // Hard redirect immediately so E2E/CI do not race a delayed timer against
      // waitForURL (toast is non-blocking). Keep a tiny yield for paint/sessionStorage.
      const go = () => {
        if (onSuccess) {
          onSuccess(targetPath);
        } else {
          // Use hard redirect for the very final step to ensure system state is fully re-synced in browser
          window.location.href = targetPath;
        }
      };
      if (typeof queueMicrotask === "function") {
        queueMicrotask(go);
      } else {
        setTimeout(go, 0);
      }

      return true;
    } catch (e) {
      const errorMsg = await resolveSetupErrorMessage(e, "An unknown error occurred.");
      wizard.errorMessage = errorMsg;
      toast.error(errorMsg, { duration: 5000 });
      logger.error("[SetupStore] completeSetup failed:", e);
      return false;
    } finally {
      wizard.isLoading = false;
      wizard.isSubmitting = false;
    }
  }

  /**
   * Clear database test error and reset UI state
   */
  function clearDbTestError() {
    wizard.errorMessage = "";
    wizard.successMessage = "";
    wizard.lastDbTestResult = null;
    wizard.lastTestFingerprint = null;
    wizard.dbTestPassed = false;
    wizard.showDbDetails = false;

    // Clear field-specific validation errors
    const clearedErrors: ValidationErrors = {};
    for (const key in wizard.validationErrors) {
      if (!["host", "port", "name", "user", "security"].includes(key)) {
        clearedErrors[key] = wizard.validationErrors[key];
      }
    }
    wizard.validationErrors = clearedErrors;
  }

  /**
   * Test Redis connection - Uses SvelteKit Form Actions
   * @returns Promise<boolean> - true if connection successful
   */
  async function testRedisConnection(): Promise<boolean> {
    wizard.isTestingRedis = true;
    wizard.redisErrorMessage = "";
    wizard.lastRedisTestResult = null;

    try {
      const data = await testRedisRemote({
        host: wizard.systemSettings.redisHost,
        port: Number(wizard.systemSettings.redisPort),
        password: (wizard.systemSettings.redisPassword || undefined) as string,
      });
      wizard.lastRedisTestResult = data;

      if (data.success) {
        wizard.redisErrorMessage = "";
        wizard.redisTestPassed = true;
        return true;
      }
      wizard.redisErrorMessage = data.error || "Redis connection failed (Non-success result).";
      wizard.redisTestPassed = false;
      return false;
    } catch (e) {
      const errorMsg = await resolveSetupErrorMessage(e, "A server error occurred.");
      wizard.redisErrorMessage = `Redis Error: ${errorMsg}`;
      wizard.redisTestPassed = false;
      return false;
    } finally {
      wizard.isTestingRedis = false;
    }
  }

  async function probeRedis(): Promise<boolean> {
    try {
      const res = await probeRemote({});
      wizard.redisAvailable = res;
      return res;
    } catch (e) {
      // Silently handle all probe failures — Redis detection is a best-effort optimization hint.
      // Common failures include: HTML error page returned as JSON (SyntaxError), network error,
      // or server not ready yet. None of these should be surfaced to the user.
      const msg =
        e instanceof Error
          ? e.message
          : typeof e === "object" && e !== null && "message" in e
            ? String((e as { message?: unknown }).message ?? "")
            : String(e ?? "");
      if (msg.includes("Unexpected token") || msg.includes("not valid JSON")) {
        logger.debug(
          "[Setup] Redis probe: server returned non-JSON (may still be initializing). Skipping.",
        );
      } else {
        logger.debug("[Setup] Redis probe failed (non-critical):", msg);
      }
      wizard.redisAvailable = false;
      return false;
    }
  }

  /**
   * Seed the wizard's production URL from the request origin.
   *
   * SSRs/requests behind the dev server must not ship a hard-coded
   * `https://localhost:5173` as the production URL. Only an empty or legacy
   * default value is replaced so a user-entered URL is never clobbered.
   */
  function seedHostProdFromOrigin(origin: string | null | undefined): string {
    const current = wizard.systemSettings.hostProd?.trim() || "";
    const resolved = normalizeSetupOrigin(origin);
    if (resolved && (current === "" || current === LEGACY_DEFAULT_HOST_PROD)) {
      wizard.systemSettings.hostProd = resolved;
    }
    return wizard.systemSettings.hostProd;
  }

  // --- CLEAR METHOD ---
  /**
   * Remove every persisted wizard key and the "setup active" session flag.
   * Also suspends the persistence writer, which would otherwise re-create the keys
   * when `clear()` resets the reactive state on the success path.
   */
  function purgePersistedWizardState() {
    persistenceSuspended = true;
    if (storage) {
      for (const key of Object.values(KEYS)) {
        storage.removeItem(key);
      }
    }
    if (typeof sessionStorage !== "undefined") {
      try {
        sessionStorage.removeItem(SETUP_SESSION_KEY);
      } catch {
        // catch-allow: sessionStorage can be blocked in privacy-restricted contexts
      }
    }
  }

  function clear() {
    const initialState = {
      dbConfig: createInitialDbConfig(),
      adminUser: createInitialAdminUser(),
      systemSettings: createInitialSystemSettings(),
      emailSettings: createInitialEmailSettings(),
      currentStep: 0,
      highestStepReached: 0,
      dbTestPassed: false,
      validationErrors: {},
      stepErrors: createInitialStepErrors(),
      isLoading: false,
      isSubmitting: false,
      lastDbTestResult: null,
      lastTestFingerprint: null,
      errorMessage: "",
      successMessage: "",
      showDbDetails: false,
      isSeeding: false,
      seedingProgress: 0,
      seedingError: null,
      isTestingRedis: false,
      redisErrorMessage: "",
      redisTestPassed: false,
      lastRedisTestResult: null,
      redisAvailable: false,
    };

    Object.assign(wizard, initialState);

    if (storage) {
      for (const key of Object.values(KEYS)) {
        storage.removeItem(key);
      }
    }
  }

  // --- LOAD METHOD ---
  function load() {
    if (isLoaded || !storage) {
      return;
    }
    try {
      const rawDb = storage.getItem(KEYS.db);
      if (rawDb && rawDb !== "undefined" && rawDb !== "null") {
        wizard.dbConfig = { ...createInitialDbConfig(), ...JSON.parse(rawDb) };
      }

      const rawAdmin = storage.getItem(KEYS.admin);
      if (rawAdmin && rawAdmin !== "undefined" && rawAdmin !== "null") {
        // Passwords are never restored; blanking them also rewrites (heals) a stale entry.
        wizard.adminUser = {
          ...createInitialAdminUser(),
          ...JSON.parse(rawAdmin),
          password: "",
          confirmPassword: "",
        };
      }

      const rawSystem = storage.getItem(KEYS.system);
      if (rawSystem && rawSystem !== "undefined" && rawSystem !== "null") {
        const loadedSystem = JSON.parse(rawSystem);

        // Migration: If old data only has ['en'], upgrade to ['en', 'de']
        if (
          Array.isArray(loadedSystem.systemLanguages) &&
          loadedSystem.systemLanguages.length === 1 &&
          loadedSystem.systemLanguages[0] === "en"
        ) {
          loadedSystem.systemLanguages = ["en", "de"];
        }
        if (
          Array.isArray(loadedSystem.contentLanguages) &&
          loadedSystem.contentLanguages.length === 1 &&
          loadedSystem.contentLanguages[0] === "en"
        ) {
          loadedSystem.contentLanguages = ["en", "de"];
        }

        wizard.systemSettings = { ...createInitialSystemSettings(), ...loadedSystem };
      }

      const rawEmail = storage.getItem(KEYS.email);
      if (rawEmail && rawEmail !== "undefined" && rawEmail !== "null") {
        wizard.emailSettings = {
          ...createInitialEmailSettings(),
          ...JSON.parse(rawEmail),
        };
      }

      const stepRaw = storage.getItem(KEYS.step);
      wizard.currentStep =
        stepRaw && stepRaw !== "undefined" && stepRaw !== "null" ? Number.parseInt(stepRaw, 10) : 0;

      const highestStepRaw = storage.getItem(KEYS.highestStep);
      wizard.highestStepReached =
        highestStepRaw && highestStepRaw !== "undefined" && highestStepRaw !== "null"
          ? Number.parseInt(highestStepRaw, 10)
          : 0;

      wizard.dbTestPassed = storage.getItem(KEYS.dbTest) === "true";

      // Sanity check
      if (wizard.currentStep > 0 && !wizard.dbTestPassed) {
        wizard.currentStep = 0;
        wizard.highestStepReached = 0;
      }
    } catch (e) {
      logger.error("Failed to load persisted state, clearing for safety:", e);
      clear();
    } finally {
      isLoaded = true;
    }
  }

  return {
    // Export the writable $state rune directly
    wizard,

    // Core methods
    setupPersistence,
    validateStep,
    load,
    clear,

    // API methods (Enterprise Service Store)
    testDatabaseConnection,
    seedDatabase,
    seedHostProdFromOrigin,
    completeSetup,
    testRedisConnection,
    clearDbTestError,
    probeRedis,

    // Derived state as getters
    get stepCompleted() {
      return stepCompleted;
    },
    get stepClickable() {
      return stepClickable;
    },
    get canProceed() {
      return canProceed;
    },
    get passwordRequirements() {
      return passwordRequirements;
    },
    get dbConfigFingerprint() {
      return dbConfigFingerprint;
    },
    get dbConfigChangedSinceTest() {
      return dbConfigChangedSinceTest;
    },
  };
}

// Create and export the singleton store instance
export const setupStore = createSetupStore();
