/**
 * Shared factory for read-only PostgreSQL analytics layers.
 *
 * Every SQL source in the domain pack is an instance of this layer: the same
 * SQL security validation, pooling, error sanitisation, and schema
 * introspection; only connection config and naming differ.
 */

import pg from "pg";
import type { PoolClient } from "pg";
import { registerShutdownTask } from "@/lib/jobs/shutdown";
import type { QueryResult } from "@/types";

const { Pool } = pg;

const DANGEROUS_PATTERNS: RegExp[] = [
  /\bINSERT\b/i,
  /\bUPDATE\b/i,
  /\bDELETE\b/i,
  /\bDROP\b/i,
  /\bTRUNCATE\b/i,
  /\bALTER\b/i,
  /\bCREATE\b/i,
  /\bGRANT\b/i,
  /\bREVOKE\b/i,
  /\bEXEC\b/i,
  /\bEXECUTE\b/i,
  /\bCALL\b/i,
  /\bCOPY\b/i,
  /\bPG_/i,
  /\bINTO\s+OUTFILE\b/i,
  /\bLOAD_FILE\b/i,
];

/** Trim whitespace and a single trailing `;` (common from LLM output). */
function normalizeReadOnlySql(sql: string): string {
  let normalized = sql.trim();
  if (normalized.endsWith(";")) {
    normalized = normalized.slice(0, -1).trimEnd();
  }
  return normalized;
}

function validateSqlSecurity(sql: string): { valid: boolean; reason?: string } {
  const normalized = normalizeReadOnlySql(sql);
  if (
    !normalized.toUpperCase().startsWith("SELECT") &&
    !normalized.toUpperCase().startsWith("WITH")
  ) {
    return { valid: false, reason: "Query must start with SELECT or WITH" };
  }
  // Block true multi-statement SQL; allow one optional terminator semicolon only.
  if (/;\s*\S/.test(normalized)) {
    return { valid: false, reason: "Query contains multiple statements" };
  }
  for (const pattern of DANGEROUS_PATTERNS) {
    if (pattern.test(normalized)) {
      return { valid: false, reason: "Query contains forbidden operations" };
    }
  }
  return { valid: true };
}

function sanitizeErrorMessage(message: string): string {
  if (
    message.includes("certificate") ||
    message.includes("SSL") ||
    message.includes("TLS")
  )
    return "Database connection error";
  if (message.includes("connection")) return "Database connection error";
  if (message.includes("permission denied"))
    return "Permission denied for this operation";
  if (message.includes("does not exist"))
    return "The requested table or column does not exist";
  if (message.includes("syntax error")) return "Query syntax error";
  if (message.includes("timeout"))
    return "Query timed out, try a simpler query";
  return "Query execution failed";
}

export interface SchemaTable {
  schema: string;
  table: string;
  columns: { name: string; type: string; nullable: boolean }[];
}

export interface ReadOnlyPgConfig {
  /** Log prefix, e.g. "source:primary". */
  name: string;
  /** Unique shutdown task id. */
  shutdownTaskName: string;
  /** Connection string getter, throws message when env var is missing. */
  getConnectionString: () => string | undefined;
  missingUrlMessage: string;
  /** Optional URL rewrite (pooler routing etc.) applied before pooling. */
  resolveUrl?: (connectionString: string) => string;
  /** Env var names for runtime tuning. */
  env: {
    allowedSchemas: string;
    maxRows: string;
    queryTimeoutMs: string;
  };
  /** Extra context appended to the init-time connection verify failure log. */
  verifyFailureHint?: string;
}

export interface ReadOnlyPgLayer {
  init: (options?: { verifyConnection?: boolean }) => void;
  query: (
    sql: string,
    params?: unknown[],
    skipValidation?: boolean,
  ) => Promise<QueryResult>;
  getSchema: () => Promise<SchemaTable[]>;
  close: () => Promise<void>;
}

const SCHEMA_TTL_MS = 5 * 60 * 1000;

export function createReadOnlyPgLayer(
  config: ReadOnlyPgConfig,
): ReadOnlyPgLayer {
  let pool: InstanceType<typeof Pool> | null = null;
  let schemaCache: { data: SchemaTable[]; timestamp: number } | null = null;

  function createPool(): InstanceType<typeof Pool> {
    const connectionString = config.getConnectionString();
    if (!connectionString) {
      throw new Error(`[${config.name}] ${config.missingUrlMessage}`);
    }

    let cleanedUrl = connectionString;
    if (config.resolveUrl) {
      cleanedUrl = config.resolveUrl(connectionString);
    } else {
      try {
        const url = new URL(connectionString);
        url.searchParams.delete("sslmode");
        cleanedUrl = url.toString();
      } catch {
        // use as-is
      }
    }

    const p = new Pool({
      connectionString: cleanedUrl,
      ssl: { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });

    p.on("error", (err: Error) => {
      console.error(`[${config.name}] Pool error:`, err.message);
    });

    return p;
  }

  function getPool(): InstanceType<typeof Pool> {
    if (!pool) {
      pool = createPool();
      registerShutdownTask(config.shutdownTaskName, close);
    }
    return pool;
  }

  async function verifyConnection(): Promise<void> {
    try {
      await getPool().query("SELECT 1");
      console.log(`[${config.name}] Connection verified`);
    } catch (err) {
      console.error(
        `[${config.name}] Connection verify failed:`,
        (err as Error).message,
        config.verifyFailureHint ?? "",
      );
    }
  }

  function init(options?: { verifyConnection?: boolean }): void {
    if (pool) return;
    getPool();
    console.log(`[${config.name}] Pool initialised`);
    if (options?.verifyConnection) {
      void verifyConnection();
    }
  }

  async function query(
    sql: string,
    params: unknown[] = [],
    skipValidation = false,
  ): Promise<QueryResult> {
    const normalizedSql = normalizeReadOnlySql(sql);
    if (!skipValidation) {
      const validation = validateSqlSecurity(normalizedSql);
      if (!validation.valid) throw new Error(validation.reason);
    }

    const activePool = getPool();
    const timeout = parseInt(process.env[config.env.queryTimeoutMs] || "30000");
    const maxRows = parseInt(process.env[config.env.maxRows] || "10000");
    let client: PoolClient | null = null;

    try {
      client = await activePool.connect();
      await client.query(`SET statement_timeout = ${timeout}`);

      // Cap unparameterized LLM-generated queries that don't already limit
      // themselves. \bLIMIT\b avoids false positives on identifiers/strings
      // that merely contain the word "limit".
      let finalSql = normalizedSql;
      const upper = normalizedSql.toUpperCase();
      if (
        !params.length &&
        (upper.startsWith("SELECT") || upper.startsWith("WITH")) &&
        !/\bLIMIT\b/i.test(normalizedSql)
      ) {
        finalSql = `${normalizedSql} LIMIT ${maxRows}`;
      }

      const result = await client.query(finalSql, params);
      return {
        rows: result.rows,
        rowCount: result.rowCount ?? 0,
        fields: result.fields?.map((f: { name: string }) => f.name) || [],
      };
    } catch (error) {
      const err = error as Error;
      console.error(`[${config.name}] Query error:`, err.message);
      throw new Error(sanitizeErrorMessage(err.message));
    } finally {
      client?.release();
    }
  }

  async function getSchema(): Promise<SchemaTable[]> {
    if (schemaCache && Date.now() - schemaCache.timestamp < SCHEMA_TTL_MS) {
      return schemaCache.data;
    }

    const activePool = getPool();
    const allowedSchemas = (process.env[config.env.allowedSchemas] || "public")
      .split(",")
      .map((s) => s.trim());

    const result = await activePool.query(
      `SELECT t.table_schema, t.table_name, c.column_name, c.data_type, c.is_nullable
       FROM information_schema.tables t
       JOIN information_schema.columns c
         ON t.table_name = c.table_name AND t.table_schema = c.table_schema
       WHERE t.table_schema = ANY($1) AND t.table_type = 'BASE TABLE'
       ORDER BY t.table_schema, t.table_name, c.ordinal_position`,
      [allowedSchemas],
    );

    const schema: Record<string, SchemaTable> = {};
    for (const row of result.rows) {
      const key = `${row.table_schema}.${row.table_name}`;
      if (!schema[key]) {
        schema[key] = {
          schema: row.table_schema,
          table: row.table_name,
          columns: [],
        };
      }
      schema[key].columns.push({
        name: row.column_name,
        type: row.data_type,
        nullable: row.is_nullable === "YES",
      });
    }

    const data = Object.values(schema);
    schemaCache = { data, timestamp: Date.now() };
    console.log(`[${config.name}] Schema cached: ${data.length} tables`);
    return data;
  }

  async function close(): Promise<void> {
    if (pool) {
      await pool.end();
      pool = null;
      schemaCache = null;
      console.log(`[${config.name}] Pool closed`);
    }
  }

  return { init, query, getSchema, close };
}
