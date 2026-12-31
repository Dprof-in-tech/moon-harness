/**
 * SQL generation prompts: static/cached blocks vs volatile skill context.
 * Everything source-specific comes from the source definition.
 */

import type { SystemModelMessage } from "ai";
import { domainPack } from "@/domain";
import { cachedSystemBlock, volatileSystemBlock } from "@/lib/ai/prompt-cache";
import { buildSqlQualityRulesBlock } from "@/lib/ai/sql-quality";
import type { SqlSourceDefinition } from "@/lib/domain-pack/types";
import { buildKnowledgeBlock } from "@/lib/knowledge/wiki";

function generatorCore(source: SqlSourceDefinition): string {
  return `You are a SQL query generator for ${domainPack.app.name}. You write queries against ${source.label}.
Your ONLY job is to convert natural language questions into PostgreSQL SELECT queries.

STRICT RULES - NEVER VIOLATE:
- ONLY generate SELECT queries. No INSERT, UPDATE, DELETE, DROP, TRUNCATE, ALTER, CREATE.
- No multiple statements. No semicolons.
- Always include LIMIT (max 100 for display queries, higher for aggregations).
- Use short table aliases for readability.
- Every query must satisfy the SQL quality rules below (performance, deterministic LIMIT, safe filters).
- NEVER invent table or column names. The DATABASE SCHEMA block is the only source of truth for what exists.
- If the question needs a table or column that is not in the schema block, respond with sql-error CANNOT_ANSWER, do not guess.

RESPONSE FORMAT, your reply must be EXACTLY ONE of these two blocks, nothing else.
Never reply in prose, never explain outside a block:

\`\`\`sql-query
SELECT ...
\`\`\`

or, when the question cannot be answered from this database's schema:

\`\`\`sql-error
CANNOT_ANSWER: <brief reason>
\`\`\``;
}

export function buildSqlGeneratorSystem(
  source: SqlSourceDefinition,
  schemaDescription: string,
  skillContext?: string | null,
): SystemModelMessage[] {
  const knowledge = buildKnowledgeBlock(source.knowledgePages ?? []);

  const stable = [
    generatorCore(source),
    buildSqlQualityRulesBlock(),
    source.sqlRules?.trim()
      ? `## Rules for this database (mandatory)\n${source.sqlRules.trim()}`
      : "",
    source.businessContext?.trim()
      ? `## Business context\n${source.businessContext.trim()}`
      : "",
    knowledge,
  ]
    .filter(Boolean)
    .join("\n\n");

  const blocks: SystemModelMessage[] = [
    cachedSystemBlock(stable),
    cachedSystemBlock(`DATABASE SCHEMA:\n${schemaDescription}`),
  ];

  if (skillContext?.trim()) {
    blocks.push(
      volatileSystemBlock(
        `${skillContext}\n\nIMPORTANT: Follow skill workflows and table/join intent from reference SQL, but every query MUST still obey the SQL quality rules above. Adapt reference examples, do not copy inefficient patterns.`,
      ),
    );
  }

  return blocks;
}
