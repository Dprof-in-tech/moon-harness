/**
 * The tables the harness keeps its own state in, and who may touch each row.
 *
 * This is the single place that knows the store's shape. The query layer uses
 * it to (1) reject unknown tables, (2) encode JSON columns, and (3) scope a
 * user's queries to their own rows. The matching DDL is store/schema.sql.
 */

export type RowScope =
  /** Rows belong to `user_id`; a user reads and writes only their own. */
  | { kind: "owner" }
  /** Owner writes; everyone may read rows where `sharedColumn` is true. */
  | { kind: "owner-or-shared"; sharedColumn: string }
  /** Rows belong to a parent row the user owns. */
  | { kind: "via-parent"; column: string; parent: string; parentKey: string }
  /** System-only. A user-scoped store may not touch the table at all. */
  | { kind: "system" };

export interface TableSpec {
  scope: RowScope;
  /** Columns stored as JSONB. */
  json?: string[];
  /** Columns of SQL type DATE (returned as "YYYY-MM-DD"). */
  date?: string[];
}

export const STORE_TABLES: Record<string, TableSpec> = {
  chat_sessions: { scope: { kind: "owner" } },
  chat_messages: {
    scope: {
      kind: "via-parent",
      column: "session_id",
      parent: "chat_sessions",
      parentKey: "id",
    },
    json: ["sources"],
  },
  skills: { scope: { kind: "owner-or-shared", sharedColumn: "is_shared" } },
  skill_activations: { scope: { kind: "owner" } },
  events: { scope: { kind: "system" }, json: ["properties"] },
  moon_durable_facts: { scope: { kind: "owner" } },
  moon_incident_bundles: { scope: { kind: "system" }, json: ["metadata"] },
  moon_incident_outcomes: { scope: { kind: "system" }, json: ["payload"] },
  moon_case_notes: { scope: { kind: "system" }, json: ["attempts"] },
  moon_decision_records: { scope: { kind: "system" }, json: ["details"] },
  moon_decision_rollup_weekly: {
    scope: { kind: "system" },
    date: ["week_start"],
  },
};

/**
 * Named write operations that need an atomic read-modify-write. Each takes
 * one positional parameter list and returns one value from its first row.
 */
export const STORE_PROCEDURES: Record<
  string,
  {
    params: string[];
    sql: string;
    result: (rows: Record<string, unknown>[]) => unknown;
  }
> = {
  moon_case_note_record_retrieval: {
    params: ["p_note_id"],
    sql: `UPDATE moon_case_notes SET retrieved_n = retrieved_n + 1, updated_at = now()
          WHERE id = $1 AND status = 'confirmed' AND retired_at IS NULL RETURNING id`,
    result: (rows) => rows.length > 0,
  },
  moon_case_note_reset_misses: {
    params: ["p_note_id"],
    sql: `UPDATE moon_case_notes SET consecutive_misses = 0, updated_at = now()
          WHERE id = $1 AND status = 'confirmed' AND retired_at IS NULL RETURNING id`,
    result: (rows) => rows.length > 0,
  },
  moon_case_note_bump_misses: {
    params: ["p_note_id"],
    sql: `UPDATE moon_case_notes SET consecutive_misses = consecutive_misses + 1, updated_at = now()
          WHERE id = $1 AND status = 'confirmed' AND retired_at IS NULL RETURNING consecutive_misses`,
    result: (rows) =>
      (rows[0]?.consecutive_misses as number | undefined) ?? null,
  },
};
