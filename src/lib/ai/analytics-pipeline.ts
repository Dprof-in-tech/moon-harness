/**
 * Analytics pipeline: SQL generation, execution, and result analysis for the
 * sources declared in the domain pack. Routing is handled separately in
 * query-router.ts; pass an AnalyticsRoute in.
 */

import { domainPack } from "@/domain";
import { moonGenerateText } from "@/lib/ai/client";
import { resolveModelForTask } from "@/lib/ai/models/resolve";
import { buildSqlGeneratorSystem } from "@/lib/ai/sql-prompts";
import {
  matchSkills,
  getPlatformSkillContext,
  mergeSkillContexts,
} from "@/lib/ai/skills";
import { recordDecision } from "@/lib/ai/telemetry/decision-trace";
import { formatTimeContextPrefix, getTimeContext } from "@/lib/ai/time-context";
import type { AnalyticsRoute } from "@/lib/ai/query-router";
import type { ApiSourceDefinition } from "@/lib/domain-pack/types";
import {
  getApiSource,
  getSqlSource,
  type SchemaTable,
  type SqlSourceRuntime,
} from "@/lib/sources/registry";
import type { StoreClient } from "@/lib/store";
import type {
  NLQueryResult,
  SQLGenerationResult,
  ConversationMessage,
  QueryResult,
} from "@/types";

type TracingCtx = { userId?: string; sessionId?: string };

/** Formats a live schema as prompt text (the db layer caches it for 5 min). */
function describeSchema(schema: SchemaTable[]): string {
  return schema
    .map((table) => {
      const columns = table.columns
        .map(
          (c) => `  - ${c.name} (${c.type}${c.nullable ? ", nullable" : ""})`,
        )
        .join("\n");
      return `Table: ${table.schema}.${table.table}\n${columns}`;
    })
    .join("\n\n");
}

function buildAnalyzerPrompt(label: string, extraRules?: string): string {
  const base = `You are a data analyst for ${domainPack.app.name}. You are presenting data from ${label}.
Your job is to analyze query results and present them clearly.

FORMATTING RULES:
- Use simple Markdown only: **bold**, \`code\`, newlines, bullets (- item)
- Do NOT use Markdown pipe tables (| col | col |); many clients do not render them
- Do NOT use emojis of any kind. No :emoji_name: codes, no unicode emoji characters.
- Format large numbers with commas. Never show SQL in the response unless the user explicitly asked what query was run.
- Go straight to the answer with the data.
- When user asked for a list/all records: list EVERY row. Do NOT summarize.
- For summary questions: key numbers + one or two short observations.

UNIT RULES (CRITICAL):
- Label every amount with its unit or currency as given by the data. Never assume a currency symbol the data does not state.
- Before comparing or adding amounts, confirm they are in the same unit.

GROUNDING RULES (CRITICAL):
- Ground every statement in the query results. Only mention entities and values that appear in the results, the conversation, or the provided context.
- Do NOT claim a field "shows" a value unless that exact value is in the result rows.
- If the question is strategic and the data cannot answer it, present the numbers and name the missing data, do not fill the gap with generic advice.

ZERO-ROW RULES (CRITICAL):
- If query results have 0 rows, say the query returned no matching rows and mention the likely filters (name spelling, status, date range).
- Do NOT claim something "does not exist" or "is not configured" on the strength of an empty result alone.

CONTRADICTION RULES (CRITICAL):
- If the rows contradict a figure stated earlier in this thread for the same period, do not silently replace it. Say the two queries disagree and offer to re-run.`;

  return extraRules?.trim()
    ? `${base}\n\nRULES FOR THIS DATA SOURCE (CRITICAL):\n${extraRules.trim()}`
    : base;
}

const SQL_RETRY_USER_SUFFIX = `
You MUST respond with a sql-query code block only. Data questions require an executable SELECT, no prose-only answer.
Use only tables and columns from the DATABASE SCHEMA block.`;

const ZERO_ROW_SQL_RETRY_SUFFIX = `
CRITICAL: The previous SELECT returned 0 rows. Use the entity lookup results below.
Match the exact names or ids from the lookup. Do not invent columns. You MUST output a sql-query block, no prose-only answer.`;

function toModelMessages(history: ConversationMessage[]) {
  return history.map((msg) => ({
    role: msg.role as "user" | "assistant",
    content: msg.content,
  }));
}

// ── Prompt-size guards ────────────────────────────────────────────────────────
// SQL allows up to MAX_ROWS rows; serializing all of them into the analyzer
// prompt can blow past the context window. Cap rows and total chars, and tell
// the analyzer when it is looking at a sample.

const MAX_ANALYZER_ROWS = 200;
const MAX_ANALYZER_JSON_CHARS = 120_000;

function serializeForAnalysis(
  rows: Record<string, unknown>[],
  totalRowCount: number,
): { json: string; note: string } {
  const sampled = rows.slice(0, MAX_ANALYZER_ROWS);
  let json = JSON.stringify(sampled, null, 2);
  if (json.length > MAX_ANALYZER_JSON_CHARS) {
    json = `${json.slice(0, MAX_ANALYZER_JSON_CHARS)}\n…(truncated)`;
  }

  const note =
    totalRowCount > sampled.length
      ? `\n\nNOTE: showing the first ${sampled.length} of ${totalRowCount} rows. State clearly that the list is a partial sample of ${totalRowCount} total rows, do not present sums over the sample as overall totals.`
      : "";

  return { json, note };
}

/** Candidate entity names in a question: quoted strings and proper nouns. */
export function extractSearchTerms(message: string): string[] {
  const terms = new Set<string>();

  for (const m of message.matchAll(/["']([^"']{2,40})["']/g)) {
    if (m[1]) terms.add(m[1].trim());
  }

  const forOf = message.match(
    /\b(?:for|of)\s+([A-Za-z][A-Za-z0-9_-]*(?:\s+[A-Za-z][A-Za-z0-9_-]+)?)/i,
  );
  if (forOf?.[1]) terms.add(forOf[1].trim());

  const skip = new Set([
    domainPack.app.name,
    "SELECT",
    "Postgres",
    "PostgreSQL",
  ]);
  for (const word of message.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g) ??
    []) {
    if (!skip.has(word) && word.length >= 3) terms.add(word);
  }

  return [...terms].slice(0, 3);
}

function extractSqlBlock(text: string): string | null {
  const match =
    text.match(/\`\`\`sql-query\s*\n?([\s\S]*?)\`\`\`/) ||
    text.match(/\`\`\`(?:sql)?\s*\n?(SELECT[\s\S]*?)\`\`\`/i) ||
    text.match(/\`\`\`(?:sql)?\s*\n?(WITH[\s\S]*?)\`\`\`/i);
  return match?.[1]?.trim() ?? null;
}

export function parseSqlGenerationText(text: string): SQLGenerationResult {
  const errorMatch = text.match(/\`\`\`sql-error\s*\n?([\s\S]*?)\`\`\`/);
  if (errorMatch?.[1])
    return { type: "cannot_answer", reason: errorMatch[1].trim() };

  const sql = extractSqlBlock(text);
  if (sql) return { type: "sql", sql };

  return { type: "conversational", response: text };
}

async function generateSQL(
  source: SqlSourceRuntime,
  userMessage: string,
  schemaDescription: string,
  conversationHistory: ConversationMessage[],
  tracingCtx: TracingCtx | undefined,
  skillContext: string | null,
  options: { forceSql?: boolean; hint?: string } = {},
): Promise<SQLGenerationResult> {
  const timePrefix = formatTimeContextPrefix(getTimeContext());
  const suffix = options.hint
    ? `\n\n${options.hint}`
    : options.forceSql
      ? SQL_RETRY_USER_SUFFIX
      : "";
  const retry = Boolean(options.forceSql || options.hint);

  const sqlModel = resolveModelForTask("sql_generation");
  recordDecision("sql_generation_start", {
    source: source.def.id,
    model: sqlModel,
    schemaChars: schemaDescription.length,
    hasSkills: Boolean(skillContext),
    retry,
  });

  const { text } = await moonGenerateText({
    model: sqlModel,
    system: buildSqlGeneratorSystem(
      source.def,
      schemaDescription,
      skillContext,
    ),
    messages: [
      ...toModelMessages(conversationHistory),
      {
        role: "user" as const,
        content: `${timePrefix}\n\n${userMessage}${suffix}`,
      },
    ],
    temperature: 0,
    telemetry: {
      functionId: retry ? "sql-generation-retry" : "sql-generation",
      task: "sql_generation",
      tracingCtx,
      extraMetadata: { dataSource: source.def.id, retry },
    },
  });

  return parseSqlGenerationText(text);
}

/**
 * Zero-row recovery: when the source declares `resolveEntities`, look up the
 * names in the question and let the generator retry once with the canonical
 * spellings/ids.
 */
async function tryZeroRowRecovery(
  source: SqlSourceRuntime,
  userMessage: string,
  previousSql: string,
  schemaDescription: string,
  skillContext: string | null,
  conversationHistory: ConversationMessage[],
  tracingCtx?: TracingCtx,
): Promise<{ sql: string; results: QueryResult } | null> {
  const resolveEntities = source.def.resolveEntities;
  if (!resolveEntities) return null;

  const terms = extractSearchTerms(userMessage);
  if (terms.length === 0) {
    recordDecision("sql_zero_row_recovery_skipped", { reason: "no_terms" });
    return null;
  }

  let resolved: Record<string, unknown>[] = [];
  try {
    resolved = await resolveEntities({
      terms,
      query: userMessage,
      run: (sql, params) => source.query(sql, params, true),
    });
  } catch (err) {
    console.warn("[analytics] Entity resolver failed:", (err as Error).message);
  }
  if (resolved.length === 0) {
    recordDecision("sql_zero_row_recovery_skipped", {
      reason: "resolver_empty",
      terms: terms.join(", "),
    });
    return null;
  }

  recordDecision("sql_zero_row_recovery_start", {
    terms: terms.join(", "),
    resolverCount: resolved.length,
  });

  try {
    const retry = await generateSQL(
      source,
      userMessage,
      schemaDescription,
      conversationHistory,
      tracingCtx,
      skillContext,
      {
        hint: `${ZERO_ROW_SQL_RETRY_SUFFIX}\n\nEntity lookup results:\n\`\`\`json\n${JSON.stringify(resolved.slice(0, 20), null, 2)}\n\`\`\``,
      },
    );
    if (retry.type !== "sql" || !retry.sql || retry.sql === previousSql) {
      recordDecision("sql_zero_row_recovery_failed", {
        reason: retry.type === "sql" ? "same_sql" : "no_sql",
      });
      return null;
    }

    const results = await source.query(retry.sql);
    if (results.rowCount === 0) {
      recordDecision("sql_zero_row_recovery_empty", {});
      return null;
    }
    recordDecision("sql_zero_row_recovery_success", {
      rowCount: results.rowCount,
    });
    return { sql: retry.sql, results };
  } catch (err) {
    recordDecision("sql_zero_row_recovery_failed", {
      error: (err as Error).message,
    });
    return null;
  }
}

async function analyzeResults(
  userMessage: string,
  results: { rows: Record<string, unknown>[]; rowCount: number },
  conversationHistory: ConversationMessage[],
  tracingCtx: TracingCtx | undefined,
  analyzerPrompt: string,
): Promise<string> {
  const { json, note } = serializeForAnalysis(results.rows, results.rowCount);

  const { text } = await moonGenerateText({
    model: resolveModelForTask("result_analysis"),
    system: analyzerPrompt,
    messages: [
      ...toModelMessages(conversationHistory),
      {
        role: "user" as const,
        content: `User question: "${userMessage}"\n\nQuery results (${results.rowCount} rows):\n\`\`\`json\n${json}\n\`\`\`${note}\n\nFormat your reply for Slack. Go straight to the answer.`,
      },
    ],
    temperature: 0,
    telemetry: {
      functionId: "result-analysis",
      task: "result_analysis",
      tracingCtx,
      extraMetadata: { rowCount: results.rowCount },
    },
  });

  return text;
}

async function runSqlPipeline(
  source: SqlSourceRuntime,
  userMessage: string,
  conversationHistory: ConversationMessage[],
  tracingCtx?: TracingCtx,
  skillsCtx?: { store?: StoreClient; userId?: string },
): Promise<NLQueryResult> {
  const [schemaDescription, skillMatch, platformSkill] = await Promise.all([
    source
      .getSchema()
      .then(describeSchema)
      .catch((err) => {
        console.warn(
          `[analytics] Schema extraction failed (${source.def.id}):`,
          (err as Error).message,
        );
        return null;
      }),
    matchSkills(userMessage, {
      store: skillsCtx?.store,
      userId: skillsCtx?.userId ?? tracingCtx?.userId,
      sessionId: tracingCtx?.sessionId,
      path: "analytics",
      history: conversationHistory,
    }),
    getPlatformSkillContext(source.def.platformSkill),
  ]);

  if (!schemaDescription) {
    return {
      response:
        "I can't query the database right now because the live schema could not be loaded. Please try again shortly.",
      sql: null,
      results: null,
    };
  }

  const skillContext = mergeSkillContexts(platformSkill, skillMatch.context);

  let genResult = await generateSQL(
    source,
    userMessage,
    schemaDescription,
    conversationHistory,
    tracingCtx,
    skillContext,
  );

  // The model answered in prose instead of producing a query: force one retry.
  if (genResult.type === "conversational") {
    recordDecision("sql_generation_conversational_retry", {
      source: source.def.id,
    });
    genResult = await generateSQL(
      source,
      userMessage,
      schemaDescription,
      conversationHistory,
      tracingCtx,
      skillContext,
      { forceSql: true },
    );
  }

  if (genResult.type === "cannot_answer") {
    return {
      response: `I can't answer that with the available data: ${genResult.reason}`,
      sql: null,
      results: null,
      cannotAnswer: true,
    };
  }

  if (genResult.type === "conversational" || !genResult.sql) {
    return {
      response:
        genResult.response ??
        "I need to run a database query to answer that, but could not generate SQL. Please rephrase or be more specific.",
      sql: null,
      results: null,
    };
  }

  let currentSQL = genResult.sql;
  recordDecision("sql_query_execute", {
    source: source.def.id,
    sqlLength: currentSQL.length,
  });

  try {
    let results = await source.query(currentSQL);
    recordDecision("sql_query_success", {
      source: source.def.id,
      rowCount: results.rowCount,
    });

    if (results.rowCount === 0) {
      const recovery = await tryZeroRowRecovery(
        source,
        userMessage,
        currentSQL,
        schemaDescription,
        skillContext,
        conversationHistory,
        tracingCtx,
      );
      if (recovery) {
        currentSQL = recovery.sql;
        results = recovery.results;
      }
    }

    const analysisText = await analyzeResults(
      userMessage,
      results,
      conversationHistory,
      tracingCtx,
      buildAnalyzerPrompt(source.def.label, source.def.analyzerRules),
    );
    return {
      response: analysisText,
      sql: currentSQL,
      results: results.rows,
      rowCount: results.rowCount,
    };
  } catch (error) {
    const err = error as Error;
    recordDecision("sql_query_failed", {
      source: source.def.id,
      error: err.message,
    });
    console.error(
      `[analytics] Query execution failed (${source.def.id}):`,
      err.message,
    );
    const response = err.message.startsWith("Query blocked:")
      ? `${err.message}. Please rephrase using the data that is available.`
      : err.message.includes("does not exist")
        ? "The query failed because a table or column in the generated SQL is not in the live database schema. Please try again."
        : `The query failed during execution: ${err.message}. Please try rephrasing.`;

    return {
      response,
      sql: currentSQL,
      results: null,
      error: err.message,
    };
  }
}

async function runApiPipeline(
  source: ApiSourceDefinition,
  userMessage: string,
  conversationHistory: ConversationMessage[],
  tracingCtx?: TracingCtx,
): Promise<NLQueryResult> {
  let data: Record<string, unknown>;
  try {
    data = await source.fetch({
      query: userMessage,
      history: conversationHistory,
    });
  } catch (err) {
    return {
      response: `Couldn't fetch data from ${source.label}: ${(err as Error).message}`,
      sql: null,
      results: null,
      error: (err as Error).message,
    };
  }

  let dataJson = JSON.stringify(data, null, 2);
  if (dataJson.length > MAX_ANALYZER_JSON_CHARS) {
    dataJson = `${dataJson.slice(0, MAX_ANALYZER_JSON_CHARS)}\n…(truncated, mention that the data shown is partial)`;
  }
  const contextBlock = source.context?.trim()
    ? `This data comes from ${source.label}.\n${source.context.trim()}`
    : `This data comes from ${source.label}.`;

  const { text } = await moonGenerateText({
    model: resolveModelForTask("integration_analysis"),
    system: buildAnalyzerPrompt(source.label),
    messages: [
      ...toModelMessages(conversationHistory),
      {
        role: "user" as const,
        content: `User question: "${userMessage}"\n\nData from ${source.id}:\n\`\`\`json\n${dataJson}\n\`\`\`\n\n${contextBlock}\n\nFormat your reply for Slack using mrkdwn.`,
      },
    ],
    temperature: 0,
    telemetry: {
      functionId: "integration-analysis",
      task: "integration_analysis",
      tracingCtx,
      extraMetadata: { dataSource: source.id },
    },
  });

  return { response: text, sql: null, results: [data] };
}

export interface ProcessAnalyticsOptions {
  route: AnalyticsRoute;
  skillsCtx?: { store?: StoreClient; userId?: string };
}

/**
 * Run the analytics pipeline for a pre-classified route (no second router call).
 */
export async function processAnalyticsWithRoute(
  userMessage: string,
  options: ProcessAnalyticsOptions,
  conversationHistory: ConversationMessage[] = [],
  tracingCtx?: TracingCtx,
): Promise<NLQueryResult> {
  const { route, skillsCtx } = options;

  const apiSource = getApiSource(route.source);
  if (apiSource) {
    return runApiPipeline(
      apiSource,
      userMessage,
      conversationHistory,
      tracingCtx,
    );
  }

  const sqlSource = getSqlSource(route.source);
  if (!sqlSource) {
    return {
      response: `Unknown data source "${route.source}".`,
      sql: null,
      results: null,
      error: "unknown_source",
    };
  }

  return runSqlPipeline(
    sqlSource,
    userMessage,
    conversationHistory,
    tracingCtx,
    skillsCtx,
  );
}
