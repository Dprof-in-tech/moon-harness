/**
 * Prompt caching helpers (AI Gateway auto + Anthropic cache breakpoints).
 *
 * @see https://vercel.com/docs/ai-gateway/models-and-providers/automatic-caching
 */

import type { SystemModelMessage } from "ai";

/** Anthropic ephemeral cache breakpoint on a system block. */
export const ANTHROPIC_EPHEMERAL_CACHE = {
  anthropic: {
    cacheControl: { type: "ephemeral" as const },
  },
} satisfies SystemModelMessage["providerOptions"];

export function cachedSystemBlock(content: string): SystemModelMessage {
  return {
    role: "system",
    content,
    providerOptions: ANTHROPIC_EPHEMERAL_CACHE,
  };
}

export function volatileSystemBlock(content: string): SystemModelMessage {
  return { role: "system", content };
}
