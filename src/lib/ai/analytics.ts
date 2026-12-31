/**
 * Analytics entry point, rate limiting and convenience wrappers.
 *
 * Pipeline: @/lib/ai/analytics-pipeline
 * Router:   @/lib/ai/router
 */

import type { StoreClient } from "@/lib/store";
import { processAnalyticsWithRoute } from "@/lib/ai/analytics-pipeline";
import {
  routeQuestion,
  assertAnalyticsRoute,
  type RouteDecision,
} from "@/lib/ai/router";
import type {
  ConversationMessage,
  NLQueryResult,
  RateLimitResult,
} from "@/types";

export {
  routeQuestion,
  type RouteDecision,
  type AnalyticsRoute,
  isSupportRoute,
  assertAnalyticsRoute,
} from "@/lib/ai/router";

export { processAnalyticsWithRoute } from "@/lib/ai/analytics-pipeline";

const rateLimiter = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX_REQUESTS = 10;

setInterval(
  () => {
    const now = Date.now();
    for (const [userId, requests] of rateLimiter) {
      const recent = requests.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
      if (recent.length === 0) rateLimiter.delete(userId);
      else rateLimiter.set(userId, recent);
    }
  },
  5 * 60 * 1000,
);

export function checkRateLimit(userId: string): RateLimitResult {
  const now = Date.now();
  const userRequests = rateLimiter.get(userId) || [];
  const recentRequests = userRequests.filter(
    (t) => now - t < RATE_LIMIT_WINDOW_MS,
  );

  if (recentRequests.length >= RATE_LIMIT_MAX_REQUESTS) {
    return {
      allowed: false,
      retryAfter: Math.ceil(
        (recentRequests[0] + RATE_LIMIT_WINDOW_MS - now) / 1000,
      ),
    };
  }

  recentRequests.push(now);
  rateLimiter.set(userId, recentRequests);
  return { allowed: true };
}

export interface ProcessAnalyticsRequestOptions {
  /** When set, skips a second call to routeQuestion. */
  route?: RouteDecision;
  skillsCtx?: { store?: StoreClient; userId?: string };
}

/**
 * Analytics pipeline entry. Routes once unless `route` is provided.
 * Support questions must use answerSupportQuery, not this function.
 */
export async function processAnalyticsRequest(
  userMessage: string,
  conversationHistory: ConversationMessage[] = [],
  tracingCtx?: { userId?: string; sessionId?: string },
  options?: ProcessAnalyticsRequestOptions,
): Promise<NLQueryResult> {
  const route =
    options?.route ??
    (await routeQuestion(userMessage, tracingCtx, conversationHistory));
  const analyticsRoute = assertAnalyticsRoute(route);

  return processAnalyticsWithRoute(
    userMessage,
    {
      route: analyticsRoute,
      skillsCtx: options?.skillsCtx,
    },
    conversationHistory,
    tracingCtx,
  );
}
