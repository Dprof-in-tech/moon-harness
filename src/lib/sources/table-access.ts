/**
 * Per-source table/column access policy.
 *
 * Filters the live schema shown to the model and rejects generated SQL that
 * references tables or columns outside the policy. Uses node-sql-parser when
 * the query parses; falls back to regex extraction for SQL the parser rejects.
 */

import type { SchemaTable } from "@/lib/db/readonly-pg";
import type { TableAccessPolicy } from "@/lib/domain-pack/types";
import {
  extractCteNames,
  parseSqlReferences,
  parseSqlTableRefs,
} from "@/lib/sources/sql-reference-parser";

export type TableAccessValidation =
  | { valid: true }
  | { valid: false; reason: string };

export interface TableAccess {
  filterSchema: (tables: SchemaTable[]) => SchemaTable[];
  validateSql: (sql: string) => TableAccessValidation;
}

const SQL_KEYWORDS = new Set([
  "select",
  "lateral",
  "unnest",
  "generate_series",
  "jsonb_array_elements",
  "json_array_elements",
]);

/** Regex fallback when the parser fails on malformed LLM SQL. */
export function extractReferencedTablesRegex(sql: string): string[] {
  const cteNames = extractCteNames(sql);
  const tables = new Set<string>();
  const re =
    /\b(?:FROM|JOIN)\s+(?:ONLY\s+)?(?:"?([a-z_][a-z0-9_]*)"?\.)?("?([a-z_][a-z0-9_]*)"?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const name = (m[3] ?? "").replace(/"/g, "").toLowerCase();
    if (name && !SQL_KEYWORDS.has(name) && !cteNames.has(name))
      tables.add(name);
  }
  return [...tables];
}

/** Prefer the AST parser; fall back to regex for the table list. */
export function extractReferencedTables(sql: string): string[] {
  const parsed = parseSqlReferences(sql);
  if (parsed && parsed.tables.length > 0) return parsed.tables;
  return extractReferencedTablesRegex(sql);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const lowerSet = (values: string[] | undefined): Set<string> =>
  new Set((values ?? []).map((v) => v.toLowerCase()));

const OPEN_ACCESS: TableAccess = {
  filterSchema: (tables) => tables,
  validateSql: () => ({ valid: true }),
};

export function createTableAccess(policy?: TableAccessPolicy): TableAccess {
  if (!policy) return OPEN_ACCESS;

  const allow = policy.allow ? lowerSet(policy.allow) : null;
  const deny = lowerSet(policy.deny);
  const denyColumns = new Map(
    Object.entries(policy.denyColumns ?? {}).map(([table, cols]) => [
      table.toLowerCase(),
      lowerSet(cols),
    ]),
  );
  const denyEverywhere = denyColumns.get("*") ?? new Set<string>();

  if (!allow && deny.size === 0 && denyColumns.size === 0) return OPEN_ACCESS;

  const isDeniedColumn = (table: string | null, column: string): boolean => {
    const col = column.toLowerCase();
    if (denyEverywhere.has(col)) return true;
    return table
      ? (denyColumns.get(table.toLowerCase())?.has(col) ?? false)
      : false;
  };

  const checkTable = (table: string): TableAccessValidation | null => {
    if (deny.has(table)) {
      return {
        valid: false,
        reason: `Query blocked: table "${table}" is not available for analytics`,
      };
    }
    if (allow && !allow.has(table)) {
      return {
        valid: false,
        reason: `Query blocked: table "${table}" is not in the allowed table list`,
      };
    }
    return null;
  };

  const blockedColumn = (label: string): TableAccessValidation => ({
    valid: false,
    reason: `Query blocked: column "${label}" is not available for analytics`,
  });

  return {
    filterSchema(tables) {
      return tables
        .filter((t) => {
          const name = t.table.toLowerCase();
          return !deny.has(name) && (!allow || allow.has(name));
        })
        .map((t) => ({
          ...t,
          columns: t.columns.filter((c) => !isDeniedColumn(t.table, c.name)),
        }));
    },

    validateSql(sql) {
      const tableRefs = parseSqlTableRefs(sql);
      const parsed = parseSqlReferences(sql);

      if (tableRefs && parsed) {
        for (const { table } of tableRefs) {
          const err = checkTable(table);
          if (err) return err;
        }
        for (const { table, column } of parsed.columns) {
          if (isDeniedColumn(table, column)) {
            return blockedColumn(table ? `${table}.${column}` : column);
          }
        }
        return { valid: true };
      }

      // Parser could not read the query: be conservative and match by text.
      for (const col of denyEverywhere) {
        if (new RegExp(`\\b${escapeRegExp(col)}\\b`, "i").test(sql)) {
          return blockedColumn(col);
        }
      }
      for (const [table, cols] of denyColumns) {
        if (table === "*") continue;
        for (const col of cols) {
          const dotted = `${table}.${col}`;
          if (new RegExp(`\\b${escapeRegExp(dotted)}\\b`, "i").test(sql)) {
            return blockedColumn(dotted);
          }
        }
      }
      for (const table of extractReferencedTablesRegex(sql)) {
        const err = checkTable(table);
        if (err) return err;
      }
      return { valid: true };
    },
  };
}
