/**
 * PostgreSQL query quality rules for the analytics SQL generator. Generic:
 * source-specific rules come from the domain pack (`sqlRules`).
 */

export function buildSchemaDisciplineBlock(): string {
  return `### Schema discipline (NON-NEGOTIABLE, read before every query)

1. **Only use tables and columns that appear in the DATABASE SCHEMA block** injected below this prompt.
   If a column is not listed on that table in the live schema, it does not exist, do not use it.
2. **Pre-output check:** For each table alias and column in your SELECT/WHERE/JOIN, confirm it exists in the schema block. If you cannot confirm, output \`sql-error\` with CANNOT_ANSWER instead of guessing.
3. **User wording is not a column name:** map the words in the question to real columns from the schema block; never assume a column exists because the user named a concept.
4. **Skills/reference SQL:** adapt patterns to the live schema; never copy a column name from an example unless that column appears on that table in the schema block.`;
}

export function buildSqlQualityRulesBlock(): string {
  return `## SQL quality (mandatory, every generated query)

${buildSchemaDisciplineBlock()}

Production PostgreSQL. Queries must be correct, secure, and efficient, not merely syntactically valid.

### Performance
- Avoid leading wildcards: never \`ILIKE '%term%'\` on large tables unless the user explicitly needs substring search and no exact/prefix match is possible. Prefer, in order:
  1. Exact: \`column ILIKE 'Term'\` (case-insensitive equality)
  2. Prefix: \`column ILIKE 'Term%'\`
  3. Substring \`%term%\` only as last resort for fuzzy name search
- Prefer filtering on indexed columns first: primary keys, foreign keys, status and timestamp columns before wide text scans.
- Avoid \`SELECT DISTINCT\` + \`ORDER BY\` on different column sets when \`GROUP BY\` on all selected non-aggregate columns is clearer.
- With \`LIMIT\`, \`ORDER BY\` must be deterministic, include enough columns to break ties (end with the primary key).
- Select only columns the user needs; no \`SELECT *\` on wide tables.
- Push filters into \`WHERE\` / \`JOIN\`.

### Filters and nulls
- Non-empty text: \`NULLIF(TRIM(column), '') IS NOT NULL\` instead of separate \`IS NOT NULL AND <> ''\`.
- Never SUM or compare amounts across different currencies or units without grouping by the unit column or converting first.

### Security
- Read-only \`SELECT\` only; never generate DML/DDL.
- No multiple statements; no semicolons.
- Do not invent tables or columns, use only the live schema block.
- Prefer literal values from the user question; avoid unnecessary dynamic SQL constructs.`;
}
