/**
 * Time context for analytics and SQL generation.
 *
 * Kept out of cached system prompts so daily/year values do not bust
 * Anthropic prompt cache prefixes.
 */

export interface TimeContext {
  todayIso: string;
  year: number;
}

export function getTimeContext(now = new Date()): TimeContext {
  return {
    todayIso: now.toISOString().split("T")[0]!,
    year: now.getFullYear(),
  };
}

/** Inject on the user turn (volatile), not the system prompt. */
export function formatTimeContextPrefix(ctx: TimeContext): string {
  return `[Query context: today is ${ctx.todayIso}; when the user names a month or date without a year, assume ${ctx.year}.]`;
}
