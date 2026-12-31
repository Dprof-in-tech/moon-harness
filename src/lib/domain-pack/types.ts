/**
 * Domain pack contract.
 *
 * Everything deployment-specific (which databases exist, what they mean, which
 * external APIs can be asked about, what the assistant is called) is declared
 * in one `DomainPack` exported from `src/domain/index.ts`. The harness in
 * `src/lib/` reads the pack and never hardcodes a business domain.
 */

import type { ConversationMessage } from "@/types";

/** Route id reserved for the knowledge/tool agent. A source may not use it. */
export const SUPPORT_ROUTE_ID = "support";

export interface TableAccessPolicy {
  /** When set, only these tables are visible in prompts and allowed in SQL. */
  allow?: string[];
  /** Tables that are always rejected (and hidden from prompts). */
  deny?: string[];
  /**
   * Columns that are always rejected, keyed by table name. Use the key "*"
   * for a column that is forbidden on every table.
   */
  denyColumns?: Record<string, string[]>;
}

export interface EntityResolverInput {
  /** Candidate names pulled from the question (quoted strings, proper nouns). */
  terms: string[];
  query: string;
  /** Read-only query function bound to this source. */
  run: (
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
}

/** A read-only PostgreSQL database the assistant can answer questions from. */
export interface SqlSourceDefinition {
  kind: "sql";
  /** Route id: lowercase, unique, not "support". */
  id: string;
  /** Human name used in prompts, e.g. "the orders database". */
  label: string;
  /** One or two sentences telling the router what lives here. */
  routeDescription: string;
  connection: {
    /** Env var holding the connection string. The source is off when unset. */
    urlEnv: string;
    /** Defaults derive from urlEnv: FOO_DATABASE_URL → FOO_ALLOWED_SCHEMAS etc. */
    allowedSchemasEnv?: string;
    maxRowsEnv?: string;
    queryTimeoutMsEnv?: string;
    /** Optional URL rewrite (pooler routing etc.) applied before pooling. */
    resolveUrl?: (connectionString: string) => string;
    /** Run a connectivity check at boot and log a hint when it fails. */
    verifyOnInit?: boolean;
    verifyFailureHint?: string;
  };
  /** Business meaning of the data: entities, relationships, units, gotchas. */
  businessContext?: string;
  /** Extra hard rules for the SQL generator (joins, naming traps, units). */
  sqlRules?: string;
  /** Extra rules for the model that turns rows into an answer. */
  analyzerRules?: string;
  /** Limit which tables/columns the model can see and query. */
  tableAccess?: TableAccessPolicy;
  /** Name of a skill in `skills/` injected into every query for this source. */
  platformSkill?: string;
  /** Knowledge page keys always injected into SQL generation for this source. */
  knowledgePages?: string[];
  /** When this matches the question, route here without asking the model. */
  routeKeywords?: RegExp;
  /**
   * Optional zero-row recovery. When a query returns nothing, the pipeline
   * calls this with names found in the question; returned rows are handed to
   * the generator for one retry (e.g. the canonical spelling of a customer).
   */
  resolveEntities?: (
    input: EntityResolverInput,
  ) => Promise<Record<string, unknown>[]>;
}

/** A non-SQL source: fetch structured data, the model writes the answer. */
export interface ApiSourceDefinition {
  kind: "api";
  id: string;
  label: string;
  routeDescription: string;
  isConfigured: () => boolean;
  fetch: (input: {
    query: string;
    history: ConversationMessage[];
  }) => Promise<Record<string, unknown>>;
  /** What the returned data means, appended to the analysis prompt. */
  context?: string;
  routeKeywords?: RegExp;
}

export type SourceDefinition = SqlSourceDefinition | ApiSourceDefinition;

export interface AlertCheckContext {
  now: Date;
  /** Trusted read-only query against a SQL source declared in this pack. */
  query: (
    sourceId: string,
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
}

export interface AlertCheckOutcome {
  triggered: boolean;
  /** Notification text (plain text). Required when triggered. */
  message?: string;
  /** Small structured summary recorded on the job result. */
  data?: Record<string, unknown>;
}

/** A scheduled check that notifies only when it finds something. */
export interface AlertCheckDefinition {
  /** Lowercase id, unique within the pack. */
  id: string;
  description: string;
  /** Cron pattern (5 fields). */
  cron: string;
  /** IANA timezone for the cron. Default: APP_TIMEZONE env, else UTC. */
  timezone?: string;
  /** Minimum seconds between two notifications from this check. Default 3600. */
  cooldownSeconds?: number;
  run: (ctx: AlertCheckContext) => Promise<AlertCheckOutcome>;
}

export interface DomainPack {
  app: {
    /** Assistant name used in prompts and replies. */
    name: string;
    /** Completes "You are {name}, ...", e.g. "the internal assistant for Acme". */
    description: string;
  };
  sources: SourceDefinition[];
  /** Fallback route when the router fails or returns something unknown. */
  defaultSourceId: string;
  knowledge?: {
    /** Repo-relative directory of markdown pages. Default: "knowledge". */
    dir?: string;
    /** Standing guidance prepended whenever knowledge pages are injected. */
    guidance?: string;
  };
  /**
   * Incident memory links conversations and fix PRs to one
   * record id (a UUID such as an order or ticket id). `entityExists` confirms
   * an id is real before anything is stored, so pasted or invented ids never
   * create rows. Without it, incident memory stays off (fail closed).
   */
  incidents?: {
    entityExists: (id: string) => Promise<boolean>;
  };
  /** Scheduled checks that post to the alerts channel when they trigger. */
  alertChecks?: AlertCheckDefinition[];
  /** Extra "question → route" lines appended to the router prompt. */
  routeExamples?: string[];
}
