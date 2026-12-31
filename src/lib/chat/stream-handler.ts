/**
 * SSE chat handler, streams tokens and heartbeats to stay within Cloudflare limits.
 */

import {
  routeQuestion,
  isSupportRoute,
  assertAnalyticsRoute,
} from "@/lib/ai/router";
import { processAnalyticsWithRoute } from "@/lib/ai/analytics-pipeline";
import {
  handleMoonQuery,
  isSqlMetaFollowUp,
  storeAnalyticsTurn,
} from "@/lib/moon/handle-query";
import {
  recordDecision,
  runWithDecisionTrace,
} from "@/lib/ai/telemetry/decision-trace";
import {
  appendMessage,
  createSession,
  deriveTitleFromMessage,
  updateSessionTitle,
} from "@/lib/db/chat";
import { track } from "@/lib/telemetry/track-server";
import { Events } from "@/lib/telemetry/events";
import { streamSupportWebAnswer } from "@/lib/support/answer-stream";
import type { StoreClient } from "@/lib/store";
import type { ConversationMessage } from "@/types";
import {
  CHAT_STREAM_HEARTBEAT_MS,
  ChatStreamWriter,
  chunkTextForStream,
} from "./sse";

export interface RunChatStreamInput {
  user: { id: string; email?: string | null };
  store: StoreClient;
  query: string;
  history: ConversationMessage[];
  sessionId?: string;
}

export async function runChatStream(
  writer: ChatStreamWriter,
  input: RunChatStreamInput,
): Promise<void> {
  const { user, store, query, history } = input;
  const trimmed = query.trim();
  const heartbeat = setInterval(() => writer.ping(), CHAT_STREAM_HEARTBEAT_MS);

  try {
    let sessionId = input.sessionId;
    let isNewSession = false;

    if (!sessionId) {
      const session = await createSession(
        store,
        user.id,
        deriveTitleFromMessage(trimmed),
      );
      sessionId = session.id;
      isNewSession = true;
      void track(user.id, Events.CHAT_SESSION_STARTED, {}, sessionId);
    } else {
      void track(user.id, Events.CHAT_SESSION_RESUMED, {}, sessionId);
    }

    writer.send("meta", {
      session_id: sessionId,
      is_new_session: isNewSession,
    });

    void track(
      user.id,
      Events.CHAT_MESSAGE_SENT,
      { char_count: trimmed.length },
      sessionId,
    );

    await appendMessage(store, sessionId, "user", trimmed);

    const requestStart = Date.now();
    const tracingCtx = { userId: user.id, sessionId };

    await runWithDecisionTrace(async () => {
      writer.send("status", {
        phase: "routing",
        message: "Routing your question…",
      });

      if (isSqlMetaFollowUp(trimmed)) {
        writer.send("status", {
          phase: "analytics",
          message: "Looking up prior query…",
        });
        const outcome = await handleMoonQuery({
          query: trimmed,
          history,
          tracingCtx,
          supportChannel: "web",
          store,
          skillsCtx: { store, userId: user.id },
        });
        if (outcome.kind === "analytics") {
          for (const chunk of chunkTextForStream(outcome.result.response)) {
            writer.send("delta", { text: chunk });
          }
          await finalizeStream({
            writer,
            store,
            userId: user.id,
            sessionId,
            isNewSession,
            query: trimmed,
            answer: outcome.result.response,
            sources: [],
            model: "analytics",
            requestStart,
            toolCallCount: 0,
          });
          return;
        }

        // Empty SQL-meta cache: handleMoonQuery fell through to normal routing.
        for (const chunk of chunkTextForStream(outcome.result.answer)) {
          writer.send("delta", { text: chunk });
        }
        await finalizeStream({
          writer,
          store,
          userId: user.id,
          sessionId,
          isNewSession,
          query: trimmed,
          answer: outcome.result.answer,
          sources: outcome.result.sources,
          model: outcome.result.model,
          requestStart,
          toolCallCount: outcome.result.toolCallCount ?? 0,
        });
        return;
      }

      const route = await routeQuestion(trimmed, tracingCtx, history);

      const answerViaSupport = async (wikiPages: string[]) => {
        const result = await streamSupportWebAnswer(
          {
            query: trimmed,
            channel: "web",
            history,
            tracingCtx,
            store,
            wikiPages,
          },
          writer,
        );

        await finalizeStream({
          writer,
          store,
          userId: user.id,
          sessionId,
          isNewSession,
          query: trimmed,
          answer: result.answer,
          sources: result.sources,
          model: result.model,
          requestStart,
          toolCallCount: result.toolCallCount ?? 0,
        });
      };

      if (isSupportRoute(route)) {
        await answerViaSupport(route.wikiPages);
        return;
      }

      const analyticsRoute = assertAnalyticsRoute(route);
      writer.send("status", {
        phase: "analytics",
        message: "Querying data…",
      });

      const result = await processAnalyticsWithRoute(
        trimmed,
        {
          route: analyticsRoute,
          skillsCtx: { store, userId: user.id },
        },
        history,
        tracingCtx,
      );

      // The router picked a data source but SQL generation says the question
      // isn't answerable from the database (misroute, or a request that needs
      // tools/knowledge). Fall through to support instead of surfacing that.
      if (result.cannotAnswer) {
        recordDecision("route_fallback_support", {
          from: analyticsRoute.source,
          fallbackClass: "cannot_answer",
        });
        writer.send("status", { phase: "routing", message: "Rerouting…" });
        await answerViaSupport([]);
        return;
      }

      await storeAnalyticsTurn(tracingCtx, {
        query: trimmed,
        sql: result.sql,
        rowCount: result.rowCount,
      });

      for (const chunk of chunkTextForStream(result.response)) {
        writer.send("delta", { text: chunk });
      }

      await finalizeStream({
        writer,
        store,
        userId: user.id,
        sessionId,
        isNewSession,
        query: trimmed,
        answer: result.response,
        sources: [],
        model: "analytics",
        requestStart,
        toolCallCount: 0,
      });
    }, tracingCtx);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Something went wrong";
    writer.send("error", { message });
  } finally {
    clearInterval(heartbeat);
  }
}

async function finalizeStream(params: {
  writer: ChatStreamWriter;
  store: StoreClient;
  userId: string;
  sessionId: string;
  isNewSession: boolean;
  query: string;
  answer: string;
  sources: Array<{ title: string; url: string }>;
  model: string;
  requestStart: number;
  toolCallCount: number;
}) {
  const {
    writer,
    store,
    userId,
    sessionId,
    isNewSession,
    query,
    answer,
    sources,
    model,
    requestStart,
    toolCallCount,
  } = params;

  await appendMessage(store, sessionId, "assistant", answer, sources);

  if (isNewSession) {
    await updateSessionTitle(store, sessionId, deriveTitleFromMessage(query));
  }

  void track(
    userId,
    Events.CHAT_RESPONSE_RECEIVED,
    {
      tool_calls: toolCallCount,
      unique_tools: 0,
      latency_ms: Date.now() - requestStart,
      model,
    },
    sessionId,
  );

  writer.send("done", {
    answer,
    resolved: true,
    escalated: false,
    sources,
    session_id: sessionId,
    is_new_session: isNewSession,
    model,
  });
}
