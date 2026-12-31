/**
 * Parse SQL references via node-sql-parser (PostgreSQL dialect).
 * Falls back to null when parse fails (caller uses regex).
 */

// CommonJS package: named imports fail under native ESM, so take the default.
import sqlParser from "node-sql-parser";

const { Parser } = sqlParser;

const parser = new Parser();
const PG_OPT = { database: "Postgresql" as const };

export type SqlReference = {
  tables: string[];
  columns: Array<{ table: string | null; column: string }>;
};

export type ParsedTableRef = {
  schema: string;
  table: string;
};

/** tableList entries are `operation::schema::table`; schema is `null` when unqualified. */
export function parseTableListEntry(entry: string): ParsedTableRef | null {
  const parts = entry.split("::");
  if (parts.length < 3) return null;
  const schemaRaw = (parts[parts.length - 2] ?? "null")
    .replace(/"/g, "")
    .toLowerCase();
  const schema = schemaRaw === "null" ? "public" : schemaRaw;
  const table = (parts[parts.length - 1] ?? "").replace(/"/g, "").toLowerCase();
  if (!table) return null;
  return { schema, table };
}

function parseColumnListEntry(
  entry: string,
): { table: string | null; column: string } | null {
  const parts = entry.split("::");
  if (parts.length < 2) return null;
  const column = (parts[parts.length - 1] ?? "")
    .replace(/"/g, "")
    .toLowerCase();
  const tablePart = parts.length >= 3 ? parts[parts.length - 2] : null;
  const table =
    tablePart && tablePart !== "null"
      ? tablePart.replace(/"/g, "").toLowerCase()
      : null;
  if (!column) return null;
  return { table, column };
}

/** Remove string literals and comments so heuristic scans cannot be tricked by quoted text. */
export function stripSqlLiteralsAndComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (sql[i] === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (sql[i] === "$") {
      const tagMatch = sql.slice(i).match(/^\$([A-Za-z0-9_]*)\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        i += tag.length;
        const end = sql.indexOf(tag, i);
        i = end === -1 ? sql.length : end + tag.length;
        out += " ";
        continue;
      }
    }
    if (sql[i] === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += " ";
      continue;
    }
    out += sql[i];
    i++;
  }
  return out;
}

function extractCteNamesFromAst(sql: string): {
  ctes: Set<string>;
  parsed: boolean;
} {
  try {
    const ast = parser.astify(sql, PG_OPT);
    const stmts = Array.isArray(ast) ? ast : [ast];
    const ctes = new Set<string>();
    for (const stmt of stmts) {
      const withClause = (
        stmt as { with?: Array<{ name?: { value?: string } }> }
      ).with;
      if (!withClause) continue;
      for (const w of withClause) {
        const name = w.name?.value;
        if (typeof name === "string") ctes.add(name.toLowerCase());
      }
    }
    return { ctes, parsed: true };
  } catch {
    return { ctes: new Set(), parsed: false };
  }
}

/**
 * Scanner fallback when astify fails (e.g. ANY($1::uuid[]) in parameterized SQL).
 * Only scans a leading WITH clause after literals/comments are stripped.
 */
export function extractCteNamesRegex(sql: string): Set<string> {
  const ctes = new Set<string>();
  const stripped = stripSqlLiteralsAndComments(sql).trim();
  if (!/^WITH(\s+RECURSIVE)?\s+/i.test(stripped)) {
    return ctes;
  }

  const body = stripped.replace(/^WITH\s+(?:RECURSIVE\s+)?/i, "");
  let pos = 0;
  let depth = 0;

  while (pos < body.length) {
    if (depth === 0) {
      const nameMatch = body
        .slice(pos)
        .match(/^([a-z_][a-z0-9_]*)\s+(?:\([^)]*\)\s+)?AS\s*\(/i);
      if (nameMatch) {
        ctes.add(nameMatch[1].toLowerCase());
        pos += nameMatch[0].length;
        depth = 1;
        continue;
      }
      const comma = body.slice(pos).match(/^\s*,\s*/);
      if (comma) {
        pos += comma[0].length;
        continue;
      }
      if (/^\s*SELECT\b/i.test(body.slice(pos))) {
        break;
      }
    }

    const ch = body[pos];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    pos++;
  }

  return ctes;
}

/** AST when parse succeeds; regex scan only on parse failure — never merge both. */
export function extractCteNames(sql: string): Set<string> {
  const { ctes, parsed } = extractCteNamesFromAst(sql);
  if (parsed) return ctes;
  return extractCteNamesRegex(sql);
}

export function parseSqlReferences(sql: string): SqlReference | null {
  try {
    const cteNames = extractCteNames(sql);
    const tables = new Set<string>();
    for (const entry of parser.tableList(sql, PG_OPT)) {
      const ref = parseTableListEntry(entry);
      if (!ref || cteNames.has(ref.table)) continue;
      tables.add(ref.table);
    }

    const columns: Array<{ table: string | null; column: string }> = [];
    for (const entry of parser.columnList(sql, PG_OPT)) {
      const c = parseColumnListEntry(entry);
      if (c) columns.push(c);
    }

    return { tables: [...tables], columns };
  } catch {
    return null;
  }
}

/** Parsed table refs retaining schema (for validation). */
export function parseSqlTableRefs(sql: string): ParsedTableRef[] | null {
  try {
    const cteNames = extractCteNames(sql);
    const refs: ParsedTableRef[] = [];
    for (const entry of parser.tableList(sql, PG_OPT)) {
      const ref = parseTableListEntry(entry);
      if (!ref || cteNames.has(ref.table)) continue;
      refs.push(ref);
    }
    return refs;
  } catch {
    return null;
  }
}
