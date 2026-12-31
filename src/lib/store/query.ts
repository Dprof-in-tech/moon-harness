/**
 * A small query layer over a SQL executor (Postgres dialect).
 *
 * Call sites describe a query with a chained builder and await it:
 *
 *   const { data, error } = await store.from("chat_sessions")
 *     .select("id, title").eq("source", "web").order("updated_at", { ascending: false });
 *
 * Results never throw: a failure comes back as `{ data: null, error }`.
 * Every value is a bound parameter. Table and column names are checked
 * against the schema or an identifier pattern before they reach SQL.
 *
 * A store made with `forUser(id)` adds the row scope from schema.ts to every
 * statement, so one user can never read or change another user's rows.
 */

import { STORE_PROCEDURES, STORE_TABLES, type TableSpec } from "./schema";

export type SqlRow = Record<string, unknown>;

/** The one function a database adapter provides. */
export type SqlExecutor = (
  sql: string,
  params: unknown[],
) => Promise<{ rows: SqlRow[] }>;

export interface StoreError {
  message: string;
  code?: string;
}

export interface StoreResult {
  // Rows are untyped at this layer; callers cast to their row type.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
  error: StoreError | null;
  count: number | null;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Invalid identifier "${name}"`);
  return `"${name}"`;
}

function columnList(columns: string | undefined): string {
  const raw = (columns ?? "*").trim();
  if (raw === "" || raw === "*") return "*";
  return raw
    .split(",")
    .map((c) => ident(c.trim()))
    .join(", ");
}

type Action = "select" | "insert" | "upsert" | "update" | "delete";
type Expect = "many" | "single" | "maybeSingle";

interface Condition {
  sql: (param: (value: unknown) => string) => string;
}

export class StoreQuery implements PromiseLike<StoreResult> {
  private action: Action = "select";
  private columns: string | undefined;
  private returning = false;
  private countOnly = false;
  private wantCount = false;
  private rows: SqlRow[] = [];
  private patch: SqlRow = {};
  private conflict: string[] = [];
  private conditions: Condition[] = [];
  private orders: string[] = [];
  private limitN: number | null = null;
  private offsetN: number | null = null;
  private expect: Expect = "many";

  constructor(
    private readonly exec: SqlExecutor,
    private readonly table: string,
    private readonly spec: TableSpec,
    private readonly userId: string | null,
  ) {}

  // ── Statement kind ────────────────────────────────────────────────

  select(
    columns?: string,
    options?: { count?: "exact"; head?: boolean },
  ): this {
    // After a write, select() asks for the written rows back.
    if (this.action === "select") {
      this.wantCount = options?.count === "exact";
      this.countOnly = Boolean(options?.head);
    } else {
      this.returning = true;
    }
    this.columns = columns;
    return this;
  }

  insert(rows: object | object[]): this {
    this.action = "insert";
    this.rows = (Array.isArray(rows) ? rows : [rows]) as SqlRow[];
    return this;
  }

  upsert(rows: object | object[], options: { onConflict: string }): this {
    this.action = "upsert";
    this.rows = (Array.isArray(rows) ? rows : [rows]) as SqlRow[];
    this.conflict = options.onConflict.split(",").map((c) => c.trim());
    return this;
  }

  update(patch: object): this {
    this.action = "update";
    this.patch = patch as SqlRow;
    return this;
  }

  delete(): this {
    this.action = "delete";
    return this;
  }

  // ── Filters ───────────────────────────────────────────────────────

  private compare(column: string, op: string, value: unknown): this {
    const col = ident(column);
    this.conditions.push({ sql: (p) => `${col} ${op} ${p(value)}` });
    return this;
  }

  eq(column: string, value: unknown): this {
    return this.compare(column, "=", value);
  }
  neq(column: string, value: unknown): this {
    return this.compare(column, "<>", value);
  }
  gt(column: string, value: unknown): this {
    return this.compare(column, ">", value);
  }
  gte(column: string, value: unknown): this {
    return this.compare(column, ">=", value);
  }
  lt(column: string, value: unknown): this {
    return this.compare(column, "<", value);
  }
  lte(column: string, value: unknown): this {
    return this.compare(column, "<=", value);
  }

  is(column: string, value: null | boolean): this {
    const col = ident(column);
    const rhs = value === null ? "NULL" : value ? "TRUE" : "FALSE";
    this.conditions.push({ sql: () => `${col} IS ${rhs}` });
    return this;
  }

  /** Only `not(column, "is", null)` is supported. */
  not(column: string, operator: "is", value: null): this {
    if (operator !== "is" || value !== null) {
      throw new Error("not() supports only (column, 'is', null)");
    }
    const col = ident(column);
    this.conditions.push({ sql: () => `${col} IS NOT NULL` });
    return this;
  }

  in(column: string, values: unknown[]): this {
    const col = ident(column);
    this.conditions.push({
      sql: (p) =>
        values.length === 0
          ? "FALSE"
          : `${col} IN (${values.map((v) => p(v)).join(", ")})`,
    });
    return this;
  }

  /** Array column contains all values, or JSON column contains the object. */
  contains(column: string, value: unknown[] | object): this {
    const col = ident(column);
    const isJson = this.spec.json?.includes(column) ?? false;
    this.conditions.push({
      sql: (p) =>
        isJson
          ? `${col} @> ${p(JSON.stringify(value))}::jsonb`
          : `${col} @> ${p(value)}`,
    });
    return this;
  }

  // ── Shape ─────────────────────────────────────────────────────────

  order(column: string, options?: { ascending?: boolean }): this {
    this.orders.push(
      `${ident(column)} ${options?.ascending === false ? "DESC" : "ASC"}`,
    );
    return this;
  }

  limit(n: number): this {
    this.limitN = Math.max(0, Math.trunc(n));
    return this;
  }

  /** Inclusive row range, zero-based. */
  range(from: number, to: number): this {
    this.offsetN = Math.max(0, Math.trunc(from));
    this.limitN = Math.max(0, Math.trunc(to) - this.offsetN + 1);
    return this;
  }

  single(): this {
    this.expect = "single";
    return this;
  }

  maybeSingle(): this {
    this.expect = "maybeSingle";
    return this;
  }

  // ── Compile ───────────────────────────────────────────────────────

  private encode(column: string, value: unknown, p: (v: unknown) => string) {
    if (this.spec.json?.includes(column)) {
      return value === null || value === undefined
        ? p(null)
        : `${p(JSON.stringify(value))}::jsonb`;
    }
    return p(value === undefined ? null : value);
  }

  /** The row-scope predicate for the current user, or null for a system store. */
  private scopeSql(
    p: (v: unknown) => string,
    forWrite: boolean,
  ): string | null {
    if (this.userId === null) return null;
    const scope = this.spec.scope;
    switch (scope.kind) {
      case "owner":
        return `"user_id" = ${p(this.userId)}`;
      case "owner-or-shared":
        return forWrite
          ? `"user_id" = ${p(this.userId)}`
          : `("user_id" = ${p(this.userId)} OR ${ident(scope.sharedColumn)} IS TRUE)`;
      case "via-parent":
        return `${ident(scope.column)} IN (SELECT ${ident(scope.parentKey)} FROM ${ident(scope.parent)} WHERE "user_id" = ${p(this.userId)})`;
      case "system":
        throw new Error(
          `Table "${this.table}" is not available to a user-scoped store`,
        );
    }
  }

  private where(p: (v: unknown) => string, forWrite: boolean): string {
    const parts = this.conditions.map((c) => c.sql(p));
    const scope = this.scopeSql(p, forWrite);
    if (scope) parts.push(scope);
    return parts.length ? ` WHERE ${parts.join(" AND ")}` : "";
  }

  /** A user may only insert rows they would be allowed to read back. */
  private checkInsertScope(): void {
    if (this.userId === null) return;
    const scope = this.spec.scope;
    if (scope.kind === "system") {
      throw new Error(
        `Table "${this.table}" is not available to a user-scoped store`,
      );
    }
    if (scope.kind === "via-parent") return; // checked against the parent in run()
    for (const row of this.rows) {
      if (row.user_id !== this.userId) {
        throw new Error(`Cannot write "${this.table}" rows for another user`);
      }
    }
  }

  compile(): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    const p = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const table = ident(this.table);
    const returning = this.returning
      ? ` RETURNING ${columnList(this.columns)}`
      : "";

    if (this.action === "select") {
      const what = this.countOnly
        ? "count(*)::int AS count"
        : columnList(this.columns);
      let sql = `SELECT ${what} FROM ${table}${this.where(p, false)}`;
      if (!this.countOnly) {
        if (this.orders.length) sql += ` ORDER BY ${this.orders.join(", ")}`;
        if (this.limitN !== null) sql += ` LIMIT ${p(this.limitN)}`;
        if (this.offsetN) sql += ` OFFSET ${p(this.offsetN)}`;
      }
      return { sql, params };
    }

    if (this.action === "insert" || this.action === "upsert") {
      this.checkInsertScope();
      if (this.rows.length === 0) throw new Error("Nothing to insert");
      const columns = [
        ...new Set(
          this.rows.flatMap((row) =>
            Object.keys(row).filter((key) => row[key] !== undefined),
          ),
        ),
      ];
      if (columns.length === 0) throw new Error("Nothing to insert");
      const cols = columns.map(ident).join(", ");
      const tuples = this.rows.map(
        (row) =>
          `(${columns.map((c) => (row[c] === undefined ? "DEFAULT" : this.encode(c, row[c], p))).join(", ")})`,
      );
      const scope = this.spec.scope;
      let sql = `INSERT INTO ${table} (${cols}) VALUES ${tuples.join(", ")}`;
      if (this.action === "upsert") {
        const conflict = this.conflict.map(ident);
        const updates = columns
          .filter((c) => !this.conflict.includes(c))
          .map((c) => `${ident(c)} = EXCLUDED.${ident(c)}`);
        sql += ` ON CONFLICT (${conflict.join(", ")}) `;
        sql += updates.length
          ? `DO UPDATE SET ${updates.join(", ")}`
          : "DO NOTHING";
        // An upsert must never take over a row owned by someone else.
        if (
          updates.length &&
          this.userId !== null &&
          scope.kind !== "via-parent"
        ) {
          sql += ` WHERE ${table}."user_id" = ${p(this.userId)}`;
        }
      }
      return { sql: sql + returning, params };
    }

    if (this.action === "update") {
      const sets = Object.keys(this.patch)
        .filter((key) => this.patch[key] !== undefined)
        .map(
          (key) => `${ident(key)} = ${this.encode(key, this.patch[key], p)}`,
        );
      if (sets.length === 0) throw new Error("Nothing to update");
      if (
        this.userId !== null &&
        "user_id" in this.patch &&
        this.patch.user_id !== this.userId
      ) {
        throw new Error("Cannot reassign a row to another user");
      }
      return {
        sql: `UPDATE ${table} SET ${sets.join(", ")}${this.where(p, true)}${returning}`,
        params,
      };
    }

    return {
      sql: `DELETE FROM ${table}${this.where(p, true)}${returning}`,
      params,
    };
  }

  // ── Run ───────────────────────────────────────────────────────────

  private normalize(row: SqlRow): SqlRow {
    const out: SqlRow = {};
    for (const [key, value] of Object.entries(row)) {
      if (value instanceof Date) {
        out[key] = this.spec.date?.includes(key)
          ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`
          : value.toISOString();
      } else {
        out[key] = value;
      }
    }
    return out;
  }

  /**
   * For a child table, a user may only insert rows under a parent they own.
   * Throws when any row points at a parent that is missing or someone else's.
   */
  private async checkParentOwnership(): Promise<void> {
    const scope = this.spec.scope;
    if (
      this.userId === null ||
      scope.kind !== "via-parent" ||
      (this.action !== "insert" && this.action !== "upsert")
    ) {
      return;
    }
    const parentIds = [
      ...new Set(this.rows.map((row) => String(row[scope.column]))),
    ];
    const { rows } = await this.exec(
      `SELECT ${ident(scope.parentKey)}::text AS id FROM ${ident(scope.parent)} WHERE "user_id" = $1 AND ${ident(scope.parentKey)}::text = ANY($2)`,
      [this.userId, parentIds],
    );
    if (rows.length !== parentIds.length) {
      throw new Error(
        `Cannot write "${this.table}" rows under another user's ${scope.parent}`,
      );
    }
  }

  private async run(): Promise<StoreResult> {
    try {
      const { sql, params } = this.compile();
      await this.checkParentOwnership();

      if (this.action === "select" && this.countOnly) {
        const { rows } = await this.exec(sql, params);
        return { data: null, error: null, count: Number(rows[0]?.count ?? 0) };
      }

      const { rows: raw } = await this.exec(sql, params);
      const isRead = this.action === "select" || this.returning;
      const rows = isRead ? raw.map((row) => this.normalize(row)) : [];
      const count = this.wantCount ? rows.length : null;

      if (this.expect === "many") {
        return { data: isRead ? rows : null, error: null, count };
      }
      if (rows.length > 1) {
        return {
          data: null,
          error: {
            message: "More than one row matched",
            code: "MULTIPLE_ROWS",
          },
          count,
        };
      }
      if (rows.length === 0 && this.expect === "single") {
        return {
          data: null,
          error: { message: "No rows matched", code: "NO_ROWS" },
          count,
        };
      }
      return { data: rows[0] ?? null, error: null, count };
    } catch (err) {
      const e = err as { message?: string; code?: string };
      return {
        data: null,
        error: { message: e.message ?? String(err), code: e.code },
        count: null,
      };
    }
  }

  then<TResult1 = StoreResult, TResult2 = never>(
    onfulfilled?:
      | ((value: StoreResult) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.run().then(onfulfilled, onrejected);
  }
}

/** A handle on the store: system-wide, or scoped to one user's rows. */
export class StoreClient {
  constructor(
    private readonly exec: SqlExecutor,
    /** Null for the system store. */
    readonly userId: string | null = null,
  ) {}

  from(table: string): StoreQuery {
    const spec = STORE_TABLES[table];
    if (!spec) throw new Error(`Unknown store table "${table}"`);
    return new StoreQuery(this.exec, table, spec, this.userId);
  }

  /** The same store, limited to what this user may read and write. */
  forUser(userId: string): StoreClient {
    if (!userId) throw new Error("forUser requires a user id");
    return new StoreClient(this.exec, userId);
  }

  /** Run a named procedure from schema.ts. System store only. */
  async rpc(name: string, args: SqlRow = {}): Promise<StoreResult> {
    try {
      if (this.userId !== null) {
        throw new Error("Procedures are not available to a user-scoped store");
      }
      const proc = STORE_PROCEDURES[name];
      if (!proc) throw new Error(`Unknown store procedure "${name}"`);
      const { rows } = await this.exec(
        proc.sql,
        proc.params.map((key) => args[key]),
      );
      return { data: proc.result(rows), error: null, count: null };
    } catch (err) {
      const e = err as { message?: string; code?: string };
      return {
        data: null,
        error: { message: e.message ?? String(err), code: e.code },
        count: null,
      };
    }
  }
}
