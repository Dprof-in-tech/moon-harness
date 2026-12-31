// Global shared interfaces for the Moon service
// These types ensure type safety across all domains: AI, Jobs, Integrations, MCP, DB

// ── DB / Query Types ─────────────────────────────────────────────────

/** Standard query result from PostgreSQL */
export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
  fields: string[];
}

// ── Analytics Pipeline Types ─────────────────────────────────────────

/** Rate limit check result */
export interface RateLimitResult {
  allowed: boolean;
  retryAfter?: number;
}

/** Result from the multi-agent analytics pipeline */
export interface NLQueryResult {
  response: string;
  sql: string | null;
  results: Record<string, unknown>[] | null;
  rowCount?: number;
  error?: string;
  /** SQL generation declined: the question isn't answerable from the database. */
  cannotAnswer?: true;
}

/** SQL generation result from the LLM */
export interface SQLGenerationResult {
  type: "sql" | "cannot_answer" | "conversational" | "failed";
  sql?: string;
  reason?: string;
  response?: string;
}

/** Conversation history message */
export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}

/** Period definition for health check queries */
export interface Period {
  start: string;
  end: string;
  label: string;
}

/** Period preset names */
export type PeriodPreset =
  | "yesterday"
  | "last_week"
  | "last_month"
  | "last_24h"
  | "last_7d"
  | "last_30d";

/** Data source that the analytics pipeline can query */
/** A source id declared in the domain pack. */
export type DataSource = string;

// ── BullMQ Job Types ─────────────────────────────────────────────────

/** Alert job payload */
export interface AlertJobData {
  triggeredAt: string;
  /** Alert check ids to run. Omit to run every check in the domain pack. */
  checks?: string[];
  [key: string]: unknown;
}

/** Weekly Moon decision-trace self-report job payload */
export interface DecisionSelfReportJobData {
  triggeredAt: string;
}

/** Standard job result */
export interface JobResult {
  success: boolean;
  message?: string;
  duration?: number;
  error?: string;
  data?: unknown;
}
