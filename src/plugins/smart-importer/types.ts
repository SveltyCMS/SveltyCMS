/**
 * @file src/plugins/smart-importer/types.ts
 * @description Standardized data models for SveltyCMS Normalized Content (SNC).
 *
 * Provides a universal abstract intermediate structure for over 36+ traditional,
 * SaaS, and headless CMS platforms.
 *
 * ### Features:
 * - unified intermediate schema (SNC)
 * - platform-aware field mapping descriptors
 * - e-commerce variant model
 * - transactional ledger tracking
 */

// ============================================================================
// SNC — SveltyCMS Normalized Content
// ============================================================================

export interface SNCEnvelope {
  /** Source platform identifier (e.g., 'wordpress', 'drupal', 'contentful', 'shopify', etc.) */
  sourcePlatform:
    | "wordpress"
    | "drupal"
    | "joomla"
    | "typo3"
    | "magento"
    | "prestashop"
    | "opencart"
    | "october"
    | "contao"
    | "silverstripe"
    | "concrete"
    | "processwire"
    | "grav"
    | "bolt"
    | "expressionengine"
    | "backdrop"
    | "craft"
    | "statamic"
    | "pimcore"
    | "cockpit"
    | "shopify"
    | "woocommerce"
    | "wix"
    | "squarespace"
    | "webflow"
    | "hubspot"
    | "duda"
    | "tilda"
    | "strapi"
    | "payload"
    | "directus"
    | "sanity"
    | "contentful"
    | "storyblok"
    | "prismic"
    | "hygraph"
    | "contentstack"
    | "kontent"
    | "builder"
    | "dato"
    | "ghost"
    | "sveltycms"
    | "csv"
    | "markdown"
    | "sql"
    | "mysql"
    | "postgresql"
    | "sqlite"
    | "api"
    | "json";
  /**
   * Row-level validation report for parsers that can reject individual source
   * records (currently CSV/TSV). The dry run surfaces bad rows instead of
   * silently importing them as garbage.
   */
  importReport?: {
    totalRows: number;
    acceptedRows: number;
    rejectedRows: number;
    errors: Array<{ row: number; reason: string }>;
  };
  /** Source platform version */
  version: string;
  /** Unique transaction token for idempotency and rollback */
  transactionToken: string;
  /** Normalized entries */
  entries: SNCEntry[];
}

export interface SNCEntry {
  /** Original primary key, node ID, or UUID from source platform */
  externalId: string;
  title: string;
  slug: string;
  status: "published" | "draft" | "pending" | "archived";
  /** Compiled semantic HTML or Markdown string */
  content?: string;
  excerpt?: string;
  createdAt?: string;
  updatedAt?: string;
  authorName?: string;
  languageCode?: string;

  /** Hierarchical structural attributes */
  parentExternalId?: string;
  menuOrder?: number;

  /** Taxonomy mapping parameters */
  taxonomies: {
    vocabularies: string[];
    terms: Record<string, string[]>;
  };

  /** Complex unmapped parameters for AI mapping engines */
  rawCustomFields: Record<string, unknown>;

  /** E-Commerce specific schema additions */
  ecommerce?: {
    sku?: string;
    price: number;
    compareAtPrice?: number;
    inventoryQuantity: number;
    weight?: number;
    variants: ProductVariant[];
  };

  /** Remote asset binaries requiring local mirroring */
  assetsToMirror: {
    externalUrl: string;
    originalId: string;
    fieldTarget: string;
    altText?: string;
  }[];
}

export interface ProductVariant {
  id: string;
  sku: string;
  title: string;
  price: number;
  inventoryQuantity: number;
  options: { name: string; value: string }[];
}

export interface FieldMapping {
  sourceField: string;
  targetField: string;
  widgetType: string;
  confidence: "high" | "medium" | "low";
  action: "map" | "merge" | "scaffold" | "ignore" | "transform";
  reason?: string;
}

export interface LedgerRecord {
  _id: string;
  transactionToken: string;
  sourcePlatform: string;
  /** Primary destination collection (also the first entry in `targetCollections`). */
  targetCollection: string;
  /** Every destination collection touched by a multi-type import. */
  targetCollections?: string[];
  timestamp: string;
  importedCount: number;
  mirroredAssetPaths: string[];
}

/** Progress descriptor for real-time SSE/UI updates */
export interface MigrationProgress {
  current: number;
  total: number;
  currentItem: string;
  phase: "extracting" | "validating" | "processing" | "loading" | "completed";
}
