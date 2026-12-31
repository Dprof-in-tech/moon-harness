/**
 * Moon AI routing hub
 *
 * Two layers:
 *   1. **Query router** (`query-router.ts`), a domain-pack source | support
 *   2. **Model router** (`models/`), gateway LLM per task
 *
 * Gateway catalog: https://vercel.com/ai-gateway/models
 *
 * Default task → model (cost-aware). Env overrides are opt-in:
 *   MOON_ENABLE_MODEL_ENV_OVERRIDES=true then MOON_MODEL_<TASK> / MOON_MODEL_TIER_<TIER>.
 *
 * | Task                  | Default model                  | Tier        |
 * | --------------------- | ------------------------------ | ----------- |
 * | route_question        | deepseek/deepseek-v4-flash     | ultra_fast  |
 * | skill_match           | deepseek/deepseek-v4-flash     | ultra_fast  |
 * | result_analysis       | deepseek/deepseek-v4-flash     | ultra_fast  |
 * | integration_analysis  | deepseek/deepseek-v4-flash     | ultra_fast  |
 * | sql_generation        | deepseek/deepseek-v4-pro       | balanced    |
 * | support_web (+ tools) | anthropic/claude-sonnet-4.6    | capable     |
 *
 * Registered alternates in GATEWAY_MODELS:
 *   google/gemma-4-26b-a4b-it, alibaba/qwen3.6-27b, + Anthropic / DeepSeek above.
 *
 * Langfuse: every LLM call uses `telemetry` on moonGenerateText/Object, model resolution,
 * decision trace (route → pipeline → SQL/tools), token usage, cache read/write, estimated USD.
 */

// ── Data-source routing ──────────────────────────────────────────────────

export {
  routeQuestion,
  type RouteDecision,
  type AnalyticsRoute,
  isSupportRoute,
  assertAnalyticsRoute,
} from "@/lib/ai/query-router";

// ── Model registry & task resolution ──────────────────────────────────────

export {
  GATEWAY_MODELS,
  TIER_DEFAULT_MODEL,
  getModelSpec,
  assertModelSpec,
  type GatewayModelSpec,
  type GatewayModelId,
  type ModelTier,
} from "@/lib/ai/models/registry";

export {
  TASK_MODEL_POLICIES,
  type MoonLlmTask,
  type TaskModelPolicy,
} from "@/lib/ai/models/tasks";

export {
  resolveModelForTask,
  resolveModelForTaskDetailed,
  resolveModelForTier,
  modelTelemetryMeta,
  modelEnvOverridesEnabled,
  listRegisteredModels,
  listTaskDefaults,
  type ResolvedModel,
  type ModelResolutionSource,
} from "@/lib/ai/models/resolve";

export { rankModelsInTier } from "@/lib/ai/models/registry";
