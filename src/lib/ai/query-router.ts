/**
 * Data-source router (not LLM model selection). Picks one destination per
 * question: a source from the domain pack, or the support agent (knowledge
 * base + tools).
 */

import { domainPack } from "@/domain";
import { moonGenerateText } from "@/lib/ai/client";
import { resolveModelForTask } from "@/lib/ai/models/resolve";
import { recordDecision } from "@/lib/ai/telemetry/decision-trace";
import { SUPPORT_ROUTE_ID } from "@/lib/domain-pack/types";
import {
  describeKnowledgeCatalog,
  getKnowledgeCatalog,
} from "@/lib/knowledge/wiki";
import { isSandboxConfigured } from "@/lib/sandbox/config";
import {
  getDefaultSourceId,
  isSourceConfigured,
  getSource,
  listConfiguredSources,
} from "@/lib/sources/registry";
import type { ConversationMessage } from "@/types";

export interface SupportRoute {
  source: typeof SUPPORT_ROUTE_ID;
  /** Knowledge pages the router selected for this question. */
  wikiPages: string[];
}

/** A source id from the domain pack. */
export interface AnalyticsRoute {
  source: string;
}

export type RouteDecision = SupportRoute | AnalyticsRoute;

export function isSupportRoute(route: RouteDecision): route is SupportRoute {
  return route.source === SUPPORT_ROUTE_ID;
}

export function assertAnalyticsRoute(route: RouteDecision): AnalyticsRoute {
  if (isSupportRoute(route)) {
    throw new Error(
      "Support questions must use answerSupportQuery, not the analytics pipeline",
    );
  }
  return route;
}

/** Parse router output: `support:page-a,page-b` or a bare source id. */
export function parseRouteModelOutput(
  raw: string,
  validPages: ReadonlySet<string> = new Set(Object.keys(getKnowledgeCatalog())),
): { source: string; wikiPages: string[] } {
  const normalized = raw.trim().toLowerCase();
  const colonIdx = normalized.indexOf(":");
  const source = colonIdx >= 0 ? normalized.slice(0, colonIdx) : normalized;
  const pagesPart = colonIdx >= 0 ? normalized.slice(colonIdx + 1) : "";

  const wikiPages = pagesPart
    ? pagesPart
        .split(",")
        .map((p) => p.trim())
        .filter((p) => validPages.has(p))
    : [];

  return { source, wikiPages };
}

/** Where to go when routing fails: the default source if usable, else support. */
function fallbackRoute(): RouteDecision {
  const fallback = getSource(getDefaultSourceId());
  return fallback && isSourceConfigured(fallback)
    ? { source: fallback.id }
    : { source: SUPPORT_ROUTE_ID, wikiPages: [] };
}

export async function routeQuestion(
  userMessage: string,
  tracingCtx?: { userId?: string; sessionId?: string },
  history: ConversationMessage[] = [],
): Promise<RouteDecision> {
  const sources = listConfiguredSources();
  const sandboxAvailable = isSandboxConfigured();

  // Deterministic pre-route: a source can claim questions by keyword.
  const keywordHit = sources.find((s) => s.routeKeywords?.test(userMessage));
  if (keywordHit) {
    recordDecision("route_question", {
      source: keywordHit.id,
      raw: "keyword",
    });
    return { source: keywordHit.id };
  }

  // Nothing to choose between: every question goes to the support agent.
  if (sources.length === 0) {
    recordDecision("route_question", {
      source: SUPPORT_ROUTE_ID,
      raw: "no_sources_configured",
    });
    return { source: SUPPORT_ROUTE_ID, wikiPages: [] };
  }

  const sourceDescriptions = [
    ...sources.map((s) => `- ${s.id}: ${s.routeDescription}`),
    `- ${SUPPORT_ROUTE_ID}: an agent that answers from the knowledge base (process docs, runbooks, reference, troubleshooting, policy) and can ACT using tools such as memory.${
      sandboxAvailable
        ? " When the sandbox VM is configured, also route here for requests to run commands, build, test, inspect files, or work inside the sandbox workspace."
        : ""
    } Choose it for explanations, procedures, and any request that needs something done rather than data looked up.`,
  ].join("\n");

  const dataIds = sources.map((s) => s.id);
  const knowledgeCatalog = describeKnowledgeCatalog();
  const examples = (domainPack.routeExamples ?? [])
    .map((line) => `- ${line}`)
    .join("\n");

  try {
    const { text } = await moonGenerateText({
      model: resolveModelForTask("route_question"),
      system: `You are the query router for ${domainPack.app.name}, ${domainPack.app.description}.
Decide which destination is best equipped to satisfy the user's LATEST message.
Earlier messages are context only.

Destinations:
${sourceDescriptions}
${knowledgeCatalog ? `\nKnowledge pages (select relevant ones when routing to ${SUPPORT_ROUTE_ID}):\n${knowledgeCatalog}\n` : ""}
How to decide:
- Route on what the user is trying to accomplish, not on which words appear. Ask: is the answer a set of rows/aggregates from a data source (${dataIds.join("/")}), or is it an explanation, a procedure, or an action that needs tools (${SUPPORT_ROUTE_ID})?
- Data questions go to the source that holds that data.
- Requests to do, run, check, build, test, inspect, or find something in an environment are actions: ${SUPPORT_ROUTE_ID}. Data sources only ever return data that already lives in them.
- Follow-ups stay on the previous destination: when the latest message refers back to the prior answer ("their", "that one", "so how much", "break it down"), classify it like the message it follows unless it clearly changes topic.
${examples ? `\nExamples (intent, not keywords):\n${examples}\n` : ""}
Output format:
- For a data source: exactly one word from: ${dataIds.join(", ")}
- For ${SUPPORT_ROUTE_ID}: "${SUPPORT_ROUTE_ID}" optionally followed by a colon and comma-separated knowledge page keys whose descriptions match the question (e.g. "${SUPPORT_ROUTE_ID}:page-one,page-two"). If no pages are relevant, just "${SUPPORT_ROUTE_ID}".
- No explanation, no punctuation beyond the colon separator.`,
      messages: [
        ...history.slice(-6).map((msg) => ({
          role: msg.role as "user" | "assistant",
          content: msg.content,
        })),
        { role: "user" as const, content: userMessage },
      ],
      temperature: 0,
      telemetry: {
        functionId: "route-question",
        task: "route_question",
        tracingCtx,
        extraMetadata: {
          availableSources: dataIds.join(","),
          sandboxAvailable,
        },
      },
    });

    const raw = text.trim().toLowerCase();
    const { source, wikiPages } = parseRouteModelOutput(raw);

    if (source === SUPPORT_ROUTE_ID) {
      recordDecision("route_question", {
        source,
        raw,
        wikiPages: wikiPages.join(","),
      });
      return { source: SUPPORT_ROUTE_ID, wikiPages };
    }
    if (dataIds.includes(source)) {
      recordDecision("route_question", { source, raw });
      return { source };
    }

    const fallback = fallbackRoute();
    recordDecision("route_question_unrecognized", {
      raw,
      fallback: fallback.source,
    });
    return fallback;
  } catch (err) {
    const fallback = fallbackRoute();
    console.error(
      `[query-router] LLM routing failed, falling back to ${fallback.source}:`,
      (err as Error).message,
    );
    recordDecision("route_question_error", {
      error: (err as Error).message,
      fallback: fallback.source,
    });
    return fallback;
  }
}
