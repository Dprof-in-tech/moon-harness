/**
 * Top-level Moon Q&A orchestrator, route once, then support or analytics.
 */

import {
  routeQuestion,
  isSupportRoute,
  assertAnalyticsRoute,
  type RouteDecision,
} from "@/lib/ai/router";
import { processAnalyticsWithRoute } from "@/lib/ai/analytics-pipeline";
import {
  answerSupportQuery,
  type SupportAnswerResult,
  type SupportChannel,
} from "@/lib/support/answer";
import {
  recordDecision,
  runWithDecisionTrace,
} from "@/lib/ai/telemetry/decision-trace";
import { redis } from "@/lib/jobs/redis";
import type { ConversationMessage, NLQueryResult } from "@/types";
import type { StoreClient } from "@/lib/store";

export type MoonQueryResult =
  | { kind: "support"; result: SupportAnswerResult }
  | { kind: "analytics"; result: NLQueryResult };

export interface HandleMoonQueryInput {
  query: string;
  history?: ConversationMessage[];
  route?: RouteDecision;
  tracingCtx?: { userId?: string; sessionId?: string };
  supportChannel: SupportChannel;
  store?: StoreClient;
  skillsCtx?: { store?: StoreClient; userId?: string };
}

interface LastAnalyticsTurn {
  query: string;
  sql: string | null;
  rowCount?: number;
}

// Recent analytics turns per session, in Redis, survives restarts and works
// across replicas (the old in-memory map remembered only the latest turn on
// one process).
const SQL_META_KEY_PREFIX = "moon:sql-meta:";
const SQL_META_MAX_TURNS = 5;
const SQL_META_TTL_SECONDS = 6 * 60 * 60;

async function rememberAnalyticsTurn(
  key: string,
  turn: LastAnalyticsTurn,
): Promise<void> {
  try {
    const turns = await recallAnalyticsTurns(key);
    turns.push(turn);
    await redis.set(
      `${SQL_META_KEY_PREFIX}${key}`,
      JSON.stringify(turns.slice(-SQL_META_MAX_TURNS)),
      "EX",
      SQL_META_TTL_SECONDS,
    );
  } catch (err) {
    console.warn(
      "[handle-query] Failed to store analytics turn:",
      (err as Error).message,
    );
  }
}

async function recallAnalyticsTurns(key: string): Promise<LastAnalyticsTurn[]> {
  try {
    const raw = await redis.get(`${SQL_META_KEY_PREFIX}${key}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as LastAnalyticsTurn[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function sessionKey(tracingCtx?: {
  userId?: string;
  sessionId?: string;
}): string | null {
  return tracingCtx?.sessionId ?? tracingCtx?.userId ?? null;
}

/** Follow-up asking what SQL ran on the previous analytics turn (often misrouted to support). */
export function isSqlMetaFollowUp(message: string): boolean {
  const q = message.trim().toLowerCase();
  return (
    /\bwhat\s+(sql|query)\b/.test(q) ||
    /\bwhich\s+query\b/.test(q) ||
    /\bquery\s+did\s+you\s+run\b/.test(q) ||
    /\bsql\s+did\s+you\s+run\b/.test(q)
  );
}

function formatSqlMetaReply(turns: LastAnalyticsTurn[]): NLQueryResult {
  const last = turns[turns.length - 1];
  const earlier = turns.slice(0, -1);
  const earlierNote =
    earlier.length > 0
      ? `\n\nEarlier queries this session: ${earlier
          .map((t) => `"${t.query}"`)
          .join(", ")}, name one if you meant a different question.`
      : "";

  if (!last.sql) {
    return {
      response: `For "${last.query}", no SQL was recorded, the prior answer may have come from docs or failed before execution.${earlierNote}`,
      sql: null,
      results: null,
    };
  }

  const rows =
    last.rowCount === undefined
      ? ""
      : ` It returned *${last.rowCount}* row${last.rowCount === 1 ? "" : "s"}.`;

  return {
    response: `For "${last.query}", I ran:\n\`\`\`\n${last.sql}\n\`\`\`${rows}${earlierNote}`,
    sql: last.sql,
    results: null,
    rowCount: last.rowCount,
  };
}

export async function handleMoonQuery(
  input: HandleMoonQueryInput,
): Promise<MoonQueryResult> {
  return runWithDecisionTrace(async () => {
    const key = sessionKey(input.tracingCtx);
    if (isSqlMetaFollowUp(input.query) && key) {
      const turns = await recallAnalyticsTurns(key);
      if (turns.length > 0) {
        recordDecision("sql_meta_follow_up", {
          fromCache: true,
          turns: turns.length,
        });
        return { kind: "analytics", result: formatSqlMetaReply(turns) };
      }
    }

    const route =
      input.route ??
      (await routeQuestion(input.query, input.tracingCtx, input.history ?? []));

    recordDecision("handle_moon_query", {
      route: route.source,
      supportChannel: input.supportChannel,
      preRouted: Boolean(input.route),
    });

    if (isSupportRoute(route)) {
      const result = await answerSupportQuery({
        query: input.query,
        channel: input.supportChannel,
        history: input.history,
        tracingCtx: input.tracingCtx,
        store: input.store,
        wikiPages: route.wikiPages,
      });
      recordDecision("support_complete", {
        model: result.model,
        toolCallCount: result.toolCallCount ?? 0,
      });
      return { kind: "support", result };
    }

    const analyticsRoute = assertAnalyticsRoute(route);
    recordDecision("analytics_pipeline_start", {
      source: analyticsRoute.source,
    });

    const result = await processAnalyticsWithRoute(
      input.query,
      {
        route: analyticsRoute,
        skillsCtx: input.skillsCtx,
      },
      input.history ?? [],
      input.tracingCtx,
    );

    if (result.cannotAnswer) {
      recordDecision("route_fallback_support", {
        from: analyticsRoute.source,
        fallbackClass: "cannot_answer",
      });
      const supportResult = await answerSupportQuery({
        query: input.query,
        channel: input.supportChannel,
        history: input.history,
        tracingCtx: input.tracingCtx,
        store: input.store,
        wikiPages: [],
      });
      recordDecision("support_complete", {
        model: supportResult.model,
        toolCallCount: supportResult.toolCallCount ?? 0,
        fromCannotAnswer: true,
      });
      return { kind: "support", result: supportResult };
    }

    await storeAnalyticsTurn(input.tracingCtx, {
      query: input.query,
      sql: result.sql,
      rowCount: result.rowCount,
    });

    recordDecision("analytics_complete", {
      hasSql: Boolean(result.sql),
      rowCount: result.rowCount ?? 0,
    });

    return { kind: "analytics", result };
  }, input.tracingCtx);
}

export async function storeAnalyticsTurn(
  tracingCtx: { userId?: string; sessionId?: string } | undefined,
  turn: LastAnalyticsTurn,
): Promise<void> {
  const key = sessionKey(tracingCtx);
  if (key) await rememberAnalyticsTurn(key, turn);
}
