/**
 * The harness's own state (chat history, user skills,
 * memory, decision records) lives behind one seam: a SQL executor.
 *
 * Plug in any Postgres-compatible database by giving the harness a function
 * that runs a parameterized statement:
 *
 *   configureStore(async (sql, params) => ({ rows: await myDb.query(sql, params) }));
 *
 * Or set STORE_DATABASE_URL and the built-in `pg` pool is used. With neither,
 * the harness still answers questions; everything that needs to remember
 * something is off. Apply store/schema.sql to the database first.
 */

import pg from "pg";
import { registerShutdownTask } from "@/lib/jobs/shutdown";
import { StoreClient, type SqlExecutor } from "./query";

export { StoreClient, StoreQuery } from "./query";
export type { SqlExecutor, SqlRow, StoreError, StoreResult } from "./query";

export class StoreNotConfiguredError extends Error {
  constructor() {
    super(
      "No store is configured. Set STORE_DATABASE_URL or call configureStore().",
    );
    this.name = "StoreNotConfiguredError";
  }
}

let configured: SqlExecutor | null = null;
let client: StoreClient | null = null;

/** Use a custom database adapter. Call before the first request. */
export function configureStore(executor: SqlExecutor | null): void {
  configured = executor;
  client = null;
}

function pgExecutor(connectionString: string): SqlExecutor {
  const pool = new pg.Pool({ connectionString, max: 5 });
  pool.on("error", (err) => {
    console.error("[store] idle client error:", err.message);
  });
  registerShutdownTask("store-pool", () => pool.end());
  return async (sql, params) => {
    const result = await pool.query(sql, params);
    return { rows: result.rows };
  };
}

export function isStoreConfigured(): boolean {
  return Boolean(configured || process.env.STORE_DATABASE_URL?.trim());
}

const unconfigured: SqlExecutor = async () => {
  throw new StoreNotConfiguredError();
};

/**
 * The system store. With no store configured, every query resolves with a
 * StoreNotConfiguredError in `error`, the same way an unreachable database
 * would, so callers that already tolerate a failed read keep working.
 */
export function getStore(): StoreClient {
  if (client) return client;
  if (!configured) {
    const url = process.env.STORE_DATABASE_URL?.trim();
    // Not cached: a later configureStore() or env change takes effect.
    if (!url) return new StoreClient(unconfigured);
    configured = pgExecutor(url);
  }
  client = new StoreClient(configured);
  return client;
}
