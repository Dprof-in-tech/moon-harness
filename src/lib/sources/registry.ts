/**
 * Runtime registry of the data sources declared in the domain pack.
 *
 * SQL sources become read-only Postgres layers (pool, statement timeout, SQL
 * security validation, schema introspection) wrapped with the source's table
 * access policy. API sources are passed through as declared.
 */

import { domainPack } from "@/domain";
import {
  createReadOnlyPgLayer,
  type ReadOnlyPgLayer,
  type SchemaTable,
} from "@/lib/db/readonly-pg";
import type {
  ApiSourceDefinition,
  SourceDefinition,
  SqlSourceDefinition,
} from "@/lib/domain-pack/types";
import { createTableAccess } from "@/lib/sources/table-access";
import type { QueryResult } from "@/types";

export type { SchemaTable } from "@/lib/db/readonly-pg";

export interface SqlSourceRuntime {
  def: SqlSourceDefinition;
  isConfigured: () => boolean;
  init: () => void;
  /** Read-only query. `skipValidation` is for trusted, hand-written SQL only. */
  query: (
    sql: string,
    params?: unknown[],
    skipValidation?: boolean,
  ) => Promise<QueryResult>;
  /** Live schema, filtered by the source's table access policy. Cached 5 min. */
  getSchema: () => Promise<SchemaTable[]>;
}

/** FOO_DATABASE_URL → "FOO"; DATABASE_URL → "". */
export function envPrefixFor(urlEnv: string): string {
  return urlEnv.replace(/_?(?:DATABASE_)?URL$/, "");
}

function buildSqlRuntime(def: SqlSourceDefinition): SqlSourceRuntime {
  const prefix = envPrefixFor(def.connection.urlEnv);
  const envName = (suffix: string) => (prefix ? `${prefix}_${suffix}` : suffix);
  const access = createTableAccess(def.tableAccess);

  const layer: ReadOnlyPgLayer = createReadOnlyPgLayer({
    name: `source:${def.id}`,
    shutdownTaskName: `source-pool:${def.id}`,
    getConnectionString: () => process.env[def.connection.urlEnv],
    missingUrlMessage: `${def.connection.urlEnv} is required`,
    resolveUrl: def.connection.resolveUrl,
    env: {
      allowedSchemas:
        def.connection.allowedSchemasEnv ?? envName("ALLOWED_SCHEMAS"),
      maxRows: def.connection.maxRowsEnv ?? envName("MAX_ROWS"),
      queryTimeoutMs:
        def.connection.queryTimeoutMsEnv ?? envName("QUERY_TIMEOUT_MS"),
    },
    verifyFailureHint: def.connection.verifyFailureHint,
  });

  return {
    def,
    isConfigured: () => Boolean(process.env[def.connection.urlEnv]?.trim()),
    init: () => layer.init({ verifyConnection: def.connection.verifyOnInit }),
    async query(sql, params = [], skipValidation = false) {
      if (!skipValidation) {
        const check = access.validateSql(sql);
        if (!check.valid) throw new Error(check.reason);
      }
      return layer.query(sql, params, skipValidation);
    },
    getSchema: async () => access.filterSchema(await layer.getSchema()),
  };
}

// Built on first use, and rebuilt if the pack's source list is replaced
// (configureDomainPack), so a pack set before bootstrap() is the one used.
let runtimesFor: SourceDefinition[] | null = null;
let runtimes = new Map<string, SqlSourceRuntime>();

function sqlRuntimes(): Map<string, SqlSourceRuntime> {
  const sources = domainPack.sources;
  if (runtimesFor !== sources) {
    runtimes = new Map(
      sources
        .filter((s): s is SqlSourceDefinition => s.kind === "sql")
        .map((def) => [def.id, buildSqlRuntime(def)]),
    );
    runtimesFor = sources;
  }
  return runtimes;
}

export function listSources(): SourceDefinition[] {
  return domainPack.sources;
}

export function isSourceConfigured(source: SourceDefinition): boolean {
  return source.kind === "sql"
    ? (sqlRuntimes().get(source.id)?.isConfigured() ?? false)
    : source.isConfigured();
}

export function listConfiguredSources(): SourceDefinition[] {
  return domainPack.sources.filter(isSourceConfigured);
}

export function getSource(id: string): SourceDefinition | undefined {
  return domainPack.sources.find((s) => s.id === id);
}

export function getSqlSource(id: string): SqlSourceRuntime | undefined {
  return sqlRuntimes().get(id);
}

export function getApiSource(id: string): ApiSourceDefinition | undefined {
  const source = getSource(id);
  return source?.kind === "api" ? source : undefined;
}

export function getDefaultSourceId(): string {
  return domainPack.defaultSourceId;
}

/** Open pools for every configured SQL source. Call once at boot. */
export function initSources(): void {
  for (const runtime of sqlRuntimes().values()) {
    if (!runtime.isConfigured()) continue;
    try {
      runtime.init();
    } catch (error) {
      console.error(
        `[sources] Failed to initialise "${runtime.def.id}":`,
        error,
      );
    }
  }
}

/**
 * Query the default source. For hand-written operational SQL (alert checks,
 * reports); throws when the default source is not a SQL source.
 */
export async function queryDefaultSource(
  sql: string,
  params: unknown[] = [],
  skipValidation = false,
): Promise<QueryResult> {
  const runtime = sqlRuntimes().get(domainPack.defaultSourceId);
  if (!runtime) {
    throw new Error(
      `Default source "${domainPack.defaultSourceId}" is not a SQL source`,
    );
  }
  return runtime.query(sql, params, skipValidation);
}
