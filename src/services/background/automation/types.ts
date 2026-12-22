/**
 * @file src/services/automation/types.ts
 * @description Type definitions for the GUI-based Automation System.
 *
 * Features:
 * - Automation flow definitions (trigger → operations chain)
 * - Trigger types: event hooks, schedule, manual
 * - Operation types: webhook, email, log, transform, condition
 * - Execution log structure
 * - Token-aware payload configuration
 */

// ── Trigger Types ──────────────────────────────────────────────

/** Events that can trigger an automation */
export type AutomationEvent =
  | "entry:create"
  | "entry:update"
  | "entry:delete"
  | "entry:publish"
  | "entry:unpublish"
  | "entry:restore"
  | "media:upload"
  | "media:delete"
  | "webhook:success"
  | "webhook:failure"
  | "ai:response"
  | "chat:message"
  // Config promotion events
  | "config.exported"
  | "config.plan.created"
  | "config.applied"
  // Content package events
  | "content.exported"
  | "content.import.started"
  | "content.import.completed"
  // Backup events
  | "backup.created"
  | "backup.restore.started"
  | "backup.restore.completed"
  // Migration events
  | "migration.applied"
  | "migration.verified"
  | "migration.failed"
  // Content sync events
  | "content.sync.started"
  | "content.sync.completed"
  // Workflow events
  | "workflow:transitioned";

/** All available automation events with metadata for the GUI */
export const AUTOMATION_EVENTS: {
  event: AutomationEvent;
  label: string;
  icon: string;
  category: "content" | "media" | "system" | "ai";
}[] = [
  {
    event: "entry:create",
    label: "Entry Created",
    icon: "mdi:file-plus-outline",
    category: "content",
  },
  {
    event: "entry:update",
    label: "Entry Updated",
    icon: "mdi:file-edit-outline",
    category: "content",
  },
  {
    event: "entry:delete",
    label: "Entry Deleted",
    icon: "mdi:file-remove-outline",
    category: "content",
  },
  {
    event: "entry:publish",
    label: "Entry Published",
    icon: "mdi:publish",
    category: "content",
  },
  {
    event: "entry:unpublish",
    label: "Entry Unpublished",
    icon: "mdi:publish-off",
    category: "content",
  },
  {
    event: "entry:restore",
    label: "Entry Restored",
    icon: "mdi:restore",
    category: "content",
  },
  {
    event: "media:upload",
    label: "Media Uploaded",
    icon: "mdi:cloud-upload-outline",
    category: "media",
  },
  {
    event: "media:delete",
    label: "Media Deleted",
    icon: "mdi:image-remove",
    category: "media",
  },
  {
    event: "webhook:success",
    label: "Webhook Succeeded",
    icon: "mdi:webhook",
    category: "system",
  },
  {
    event: "webhook:failure",
    label: "Webhook Failed",
    icon: "mdi:webhook",
    category: "system",
  },
  {
    event: "ai:response",
    label: "AI Response Received",
    icon: "mdi:robot-outline",
    category: "ai",
  },
  {
    event: "chat:message",
    label: "Chat Message Sent",
    icon: "mdi:chat-outline",
    category: "ai",
  },
  {
    event: "config.exported",
    label: "Config Exported",
    icon: "mdi:file-export-outline",
    category: "system",
  },
  {
    event: "config.plan.created",
    label: "Config Plan Created",
    icon: "mdi:clipboard-list-outline",
    category: "system",
  },
  {
    event: "config.applied",
    label: "Config Applied",
    icon: "mdi:file-import-outline",
    category: "system",
  },
  {
    event: "content.exported",
    label: "Content Exported",
    icon: "mdi:file-export-outline",
    category: "content",
  },
  {
    event: "content.import.started",
    label: "Content Import Started",
    icon: "mdi:file-import-outline",
    category: "content",
  },
  {
    event: "content.import.completed",
    label: "Content Import Completed",
    icon: "mdi:file-check-outline",
    category: "content",
  },
  {
    event: "backup.created",
    label: "Backup Created",
    icon: "mdi:backup-restore",
    category: "system",
  },
  {
    event: "backup.restore.started",
    label: "Backup Restore Started",
    icon: "mdi:database-import-outline",
    category: "system",
  },
  {
    event: "backup.restore.completed",
    label: "Backup Restore Completed",
    icon: "mdi:database-check-outline",
    category: "system",
  },
  {
    event: "migration.applied",
    label: "Migration Applied",
    icon: "mdi:database-arrow-up-outline",
    category: "system",
  },
  {
    event: "migration.verified",
    label: "Migration Verified",
    icon: "mdi:database-check-outline",
    category: "system",
  },
  {
    event: "migration.failed",
    label: "Migration Failed",
    icon: "mdi:database-alert-outline",
    category: "system",
  },
  {
    event: "content.sync.started",
    label: "Content Sync Started",
    icon: "mdi:sync",
    category: "content",
  },
  {
    event: "content.sync.completed",
    label: "Content Sync Completed",
    icon: "mdi:sync-check",
    category: "content",
  },
  {
    event: "workflow:transitioned",
    label: "Workflow Transitioned",
    icon: "mdi:state-machine",
    category: "content",
  },
];

export type TriggerType = "event" | "schedule" | "manual";

export interface AutomationTrigger {
  /** Restrict to specific collections (empty = all) */
  collections?: string[];
  /** Cron expression for schedule triggers */
  cron?: string;
  /** Human-readable cron description */
  cronLabel?: string;
  /** Event hook config */
  events?: AutomationEvent[];
  type: TriggerType;
}

// ── Operation Types ────────────────────────────────────────────

export type OperationType =
  | "webhook"
  | "email"
  | "log"
  | "set_field"
  | "condition"
  | "agentic_task";

/** All operation types with metadata for the GUI */
export const OPERATION_TYPES: {
  type: OperationType;
  label: string;
  icon: string;
  description: string;
}[] = [
  {
    type: "webhook",
    label: "Send Webhook",
    icon: "mdi:webhook",
    description: "Send an HTTP POST request to an external URL",
  },
  {
    type: "email",
    label: "Send Email",
    icon: "mdi:email-outline",
    description: "Send an email notification",
  },
  {
    type: "log",
    label: "Log Message",
    icon: "mdi:text-box-outline",
    description: "Write a message to the system log",
  },
  {
    type: "set_field",
    label: "Set Field",
    icon: "mdi:form-textbox",
    description: "Modify a field value on the entry",
  },
  {
    type: "condition",
    label: "Condition",
    icon: "mdi:source-branch",
    description: "Only continue if a condition is met",
  },
  {
    type: "agentic_task",
    label: "Agentic Task",
    icon: "mdi:robot",
    description:
      "Trigger an AI-powered background task (summarize, translate, enrich, classify, or tag content)",
  },
];

/** Webhook operation config */
export interface WebhookOperationConfig {
  /** Token-aware body template (resolved at execution) */
  body?: string;
  headers?: Record<string, string>;
  method?: "POST" | "PUT" | "PATCH";
  secret?: string;
  url: string;
}

/** Email operation config */
export interface EmailOperationConfig {
  /** Token-aware HTML body template */
  body: string;
  /** Token-aware subject template */
  subject: string;
  /** Token-aware recipient (e.g. "{{ entry.author_email }}") */
  to: string;
}

/** Log operation config */
export interface LogOperationConfig {
  level: "info" | "warn" | "error";
  /** Token-aware message template */
  message: string;
}

/** Set field operation config */
export interface SetFieldOperationConfig {
  /** Target field name */
  field: string;
  /** Token-aware value expression */
  value: string;
}

/** Condition operation config */
export interface ConditionOperationConfig {
  /** Field to check */
  field: string;
  operator: "equals" | "not_equals" | "contains" | "not_contains" | "exists" | "not_exists";
  /** Value to compare against */
  value?: string;
}

/** Agentic task operation config — triggers AI-powered background processing */
export interface AgenticTaskOperationConfig {
  /** The AI task to perform */
  taskType: "summarize" | "translate" | "enrich" | "classify" | "generate_tags";
  /** Token-aware prompt template (resolved at execution) */
  prompt?: string;
  /** Target language for translation tasks */
  targetLanguage?: string;
  /** Target field to write the AI result back to */
  targetField?: string;
  /** Ollama model override (uses default from settings if omitted) */
  model?: string;
  /** Timeout in milliseconds (default: 30000) */
  timeout?: number;
}

export type OperationConfig =
  | WebhookOperationConfig
  | EmailOperationConfig
  | LogOperationConfig
  | SetFieldOperationConfig
  | ConditionOperationConfig
  | AgenticTaskOperationConfig;

export interface AutomationOperation {
  config: OperationConfig;
  id: string;
  label?: string;
  /** If true, stop the chain on failure */
  stopOnError?: boolean;
  type: OperationType;
}

// ── Automation Flow ────────────────────────────────────────────

export interface AutomationFlow {
  active: boolean;
  /** Metadata */
  createdAt: string;
  description?: string;
  failureCount?: number;
  id: string;
  /** Execution stats */
  lastTriggered?: string;
  name: string;
  operations: AutomationOperation[];
  trigger: AutomationTrigger;
  triggerCount?: number;
  updatedAt: string;
  tenantId: string; // Added for multi-tenancy
}

// ── Execution Log ──────────────────────────────────────────────

export type ExecutionStatus = "success" | "failure" | "skipped";

export interface ExecutionLogEntry {
  automationId: string;
  automationName: string;
  /** Total duration in ms */
  duration: number;
  event: AutomationEvent | "manual" | "schedule";
  id: string;
  /** Per-operation results */
  operationResults: {
    operationId: string;
    type: OperationType;
    status: ExecutionStatus;
    duration: number;
    error?: string;
    /** Resolved output of a `log` operation (the written message). */
    output?: string;
  }[];
  status: ExecutionStatus;
  timestamp: string;
  /** Trigger payload snapshot */
  triggerPayload?: unknown;
  tenantId: string; // Added for multi-tenancy
}

// ── Event Bus Types ────────────────────────────────────────────

export interface AutomationEventPayload {
  collection?: string;
  data?: Record<string, unknown>;
  entryId?: string;
  event: AutomationEvent;
  previousData?: Record<string, unknown>;
  timestamp: string;
  user?: { email?: string; username?: string; _id?: string };
  tenantId: string; // Added for multi-tenancy
}
