/**
 * Vercel AI Gateway model catalog for Moon.
 *
 * IDs must match https://vercel.com/ai-gateway/models
 * Pricing is per-million tokens (input / output) for routing decisions.
 */

export type ModelTier =
  | "ultra_fast" // cheapest, high throughput, classifiers, formatters
  | "fast" // cheap + capable - answers, analysis
  | "balanced" // mid-tier - SQL generation, multi-step reasoning
  | "capable" // tool-heavy / complex support
  | "premium"; // highest quality when cost is secondary

export interface GatewayModelSpec {
  /** Gateway model id, e.g. deepseek/deepseek-v4-flash */
  id: string;
  label: string;
  provider: string;
  tier: ModelTier;
  contextTokens: number;
  /** USD per 1M input tokens */
  inputPerM: number;
  /** USD per 1M output tokens */
  outputPerM: number;
  /** Typical gateway latency (seconds), for docs / future routing */
  latencySec?: number;
  throughputTps?: number;
  /** Tool calling reliably supported */
  supportsTools?: boolean;
  /** Structured output / JSON */
  supportsStructuredOutput?: boolean;
  notes?: string;
}

export const GATEWAY_MODELS = {
  // ── Anthropic (defaults for reliability) ─────────────────────────────
  "anthropic/claude-sonnet-4.6": {
    id: "anthropic/claude-sonnet-4.6",
    label: "Claude Sonnet 4.6",
    provider: "anthropic",
    tier: "capable",
    contextTokens: 1_000_000,
    inputPerM: 5.0,
    outputPerM: 25.0,
    supportsTools: true,
    supportsStructuredOutput: true,
    notes: "Default for web support with MCP tools.",
  },
  "anthropic/claude-haiku-4.5": {
    id: "anthropic/claude-haiku-4.5",
    label: "Claude Haiku 4.5",
    provider: "anthropic",
    tier: "fast",
    contextTokens: 200_000,
    inputPerM: 1.0,
    outputPerM: 5.0,
    supportsTools: true,
    supportsStructuredOutput: true,
    notes: "Fallback for structured extraction and routing.",
  },

  // ── DeepSeek (cost-optimized) ──────────────────────────────────────────
  "deepseek/deepseek-v4-flash": {
    id: "deepseek/deepseek-v4-flash",
    label: "DeepSeek V4 Flash",
    provider: "deepseek",
    tier: "ultra_fast",
    contextTokens: 1_000_000,
    inputPerM: 0.14,
    outputPerM: 0.28,
    latencySec: 0.9,
    throughputTps: 121,
    supportsTools: true,
    supportsStructuredOutput: true,
    notes: "Cheap classifiers and formatters.",
  },
  "deepseek/deepseek-v4-pro": {
    id: "deepseek/deepseek-v4-pro",
    label: "DeepSeek V4 Pro",
    provider: "deepseek",
    tier: "balanced",
    contextTokens: 1_000_000,
    inputPerM: 0.43,
    outputPerM: 0.87,
    latencySec: 0.4,
    throughputTps: 44,
    supportsStructuredOutput: true,
    notes: "Strong default for SQL generation vs Sonnet cost.",
  },

  // ── Google / Alibaba (budget alternatives) ─────────────────────────────
  "google/gemma-4-26b-a4b-it": {
    id: "google/gemma-4-26b-a4b-it",
    label: "Gemma 4 26B",
    provider: "google",
    tier: "ultra_fast",
    contextTokens: 262_000,
    inputPerM: 0.13,
    outputPerM: 0.4,
    latencySec: 0.3,
    throughputTps: 86,
    notes: "Ultra-cheap; 262K context. Good for routing labels.",
  },
  "alibaba/qwen3.6-27b": {
    id: "alibaba/qwen3.6-27b",
    label: "Qwen 3.6 27B",
    provider: "alibaba",
    tier: "fast",
    contextTokens: 256_000,
    inputPerM: 0.6,
    outputPerM: 3.6,
    latencySec: 1.1,
    throughputTps: 146,
    notes: "Mid-budget alternative for analysis formatting.",
  },

  // ── Larger general-purpose models ──────────────────────────────────────
  "alibaba/qwen3.7-plus": {
    id: "alibaba/qwen3.7-plus",
    label: "Qwen 3.7 Plus",
    provider: "alibaba",
    tier: "capable",
    contextTokens: 131_072,
    inputPerM: 0.4,
    outputPerM: 1.06,
    supportsTools: true,
    notes: "Capable tier.",
  },
  "alibaba/qwen3.5-flash": {
    id: "alibaba/qwen3.5-flash",
    label: "Qwen 3.5 Flash",
    provider: "alibaba",
    tier: "fast",
    contextTokens: 131_072,
    inputPerM: 0.1,
    outputPerM: 0.4,
    supportsTools: true,
    notes: "Fast tier.",
  },
} as const satisfies Record<string, GatewayModelSpec>;

export type GatewayModelId = keyof typeof GATEWAY_MODELS;

export function getModelSpec(modelId: string): GatewayModelSpec | undefined {
  return GATEWAY_MODELS[modelId as GatewayModelId];
}

export function assertModelSpec(modelId: string): GatewayModelSpec {
  const spec = getModelSpec(modelId);
  if (!spec) {
    throw new Error(`Unknown gateway model id: ${modelId}`);
  }
  return spec;
}

/** Models in a tier sorted by input cost, then typical latency. */
export function rankModelsInTier(tier: ModelTier): GatewayModelSpec[] {
  return (Object.values(GATEWAY_MODELS) as GatewayModelSpec[])
    .filter((m) => m.tier === tier)
    .sort((a, b) => {
      if (a.inputPerM !== b.inputPerM) return a.inputPerM - b.inputPerM;
      return (a.latencySec ?? 999) - (b.latencySec ?? 999);
    });
}

/** Models grouped by tier for env overrides (MOON_MODEL_TIER_<TIER>). */
export const TIER_DEFAULT_MODEL: Record<ModelTier, GatewayModelId> = {
  ultra_fast: "deepseek/deepseek-v4-flash",
  fast: "deepseek/deepseek-v4-flash",
  balanced: "deepseek/deepseek-v4-pro",
  capable: "anthropic/claude-sonnet-4.6",
  premium: "anthropic/claude-sonnet-4.6",
};
