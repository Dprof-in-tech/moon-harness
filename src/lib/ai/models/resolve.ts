import {
  GATEWAY_MODELS,
  TIER_DEFAULT_MODEL,
  assertModelSpec,
  getModelSpec,
  rankModelsInTier,
  type GatewayModelId,
  type GatewayModelSpec,
  type ModelTier,
} from "./registry";
import {
  TASK_MODEL_POLICIES,
  type MoonLlmTask,
  type TaskModelPolicy,
} from "./tasks";
import type { LanguageModel } from "ai";

export type ModelResolutionSource = "task_default" | "task_env" | "tier_env";

export interface ResolvedModel {
  modelId: string;
  task: MoonLlmTask;
  spec: GatewayModelSpec;
  resolutionSource: ModelResolutionSource;
  /** Why this model was chosen (for Langfuse). */
  resolutionReason: string;
  tier: ModelTier;
  inputPerM: number;
  outputPerM: number;
  typicalLatencySec?: number;
  warnings: string[];
  /** Other registered models in the same tier, cheapest first. */
  alternatesInTier: string[];
}

function envKeyForTask(task: MoonLlmTask): string {
  return `MOON_MODEL_${task.toUpperCase()}`;
}

function envKeyForTier(tier: ModelTier): string {
  return `MOON_MODEL_TIER_${tier.toUpperCase()}`;
}

function readEnvOverride(key: string): string | undefined {
  const value = process.env[key]?.trim();
  return value && value.length > 0 ? value : undefined;
}

/** Env overrides are opt-in until the default matrix is validated in production. */
export function modelEnvOverridesEnabled(): boolean {
  return process.env.MOON_ENABLE_MODEL_ENV_OVERRIDES === "true";
}

function pickModelForPolicy(policy: TaskModelPolicy): {
  modelId: string;
  source: ModelResolutionSource;
  reason: string;
} {
  if (modelEnvOverridesEnabled()) {
    const taskOverride = readEnvOverride(envKeyForTask(policy.task));
    if (taskOverride) {
      return {
        modelId: taskOverride,
        source: "task_env",
        reason: `MOON_MODEL_${policy.task.toUpperCase()} override`,
      };
    }

    const spec = getModelSpec(policy.defaultModel);
    if (spec) {
      const tierOverride = readEnvOverride(envKeyForTier(spec.tier));
      if (tierOverride) {
        return {
          modelId: tierOverride,
          source: "tier_env",
          reason: `MOON_MODEL_TIER_${spec.tier.toUpperCase()} override`,
        };
      }
    }
  }

  const spec = assertModelSpec(policy.defaultModel);
  return {
    modelId: policy.defaultModel,
    source: "task_default",
    reason: `task default (${spec.tier}, $${spec.inputPerM}/M in, ~${spec.latencySec ?? "?"}s)`,
  };
}

function validatePolicyConstraints(
  modelId: string,
  policy: TaskModelPolicy,
): string[] {
  const warnings: string[] = [];
  const spec = assertModelSpec(modelId);

  if (policy.requiresTools && !spec.supportsTools) {
    warnings.push(
      `${modelId} may not support tools; task=${policy.task} needs tool calling`,
    );
  }
  if (
    policy.requiresStructuredOutput &&
    spec.supportsStructuredOutput === false
  ) {
    warnings.push(
      `${modelId} may not support structured output; task=${policy.task}`,
    );
  }
  return warnings;
}

/**
 * Resolve gateway model with full metadata for Langfuse and cost/latency awareness.
 */
export function resolveModelForTaskDetailed(task: MoonLlmTask): ResolvedModel {
  const policy = TASK_MODEL_POLICIES[task];
  const picked = pickModelForPolicy(policy);

  const spec = assertModelSpec(picked.modelId);
  const warnings = validatePolicyConstraints(picked.modelId, policy);

  return {
    modelId: picked.modelId,
    task,
    spec,
    resolutionSource: picked.source,
    resolutionReason: picked.reason,
    tier: spec.tier,
    inputPerM: spec.inputPerM,
    outputPerM: spec.outputPerM,
    typicalLatencySec: spec.latencySec,
    warnings,
    alternatesInTier: rankModelsInTier(spec.tier)
      .map((m) => m.id)
      .filter((id) => id !== picked.modelId),
  };
}

/**
 * Resolve the gateway model id for a Moon LLM task.
 */
export function resolveModelForTask(task: MoonLlmTask): string {
  return resolveModelForTaskDetailed(task).modelId;
}

/** Langfuse / telemetry metadata for a resolved model */
export function modelTelemetryMeta(
  task: MoonLlmTask,
): Record<string, string | number> {
  const resolved = resolveModelForTaskDetailed(task);
  return {
    moon_task: task,
    moon_model: resolved.modelId,
    moon_model_tier: resolved.tier,
    moon_model_label: resolved.spec.label,
    moon_model_provider: resolved.spec.provider,
    moon_resolution_source: resolved.resolutionSource,
    moon_resolution_reason: resolved.resolutionReason,
    moon_input_per_m_usd: resolved.inputPerM,
    moon_output_per_m_usd: resolved.outputPerM,
    ...(resolved.typicalLatencySec != null
      ? { moon_typical_latency_sec: resolved.typicalLatencySec }
      : {}),
    ...(resolved.warnings.length > 0
      ? { moon_model_warnings: resolved.warnings.join("; ") }
      : {}),
    ...(resolved.alternatesInTier.length > 0
      ? { moon_tier_alternates: resolved.alternatesInTier.join(",") }
      : {}),
  };
}

export function listRegisteredModels(): GatewayModelId[] {
  return Object.keys(GATEWAY_MODELS) as GatewayModelId[];
}

export function listTaskDefaults(): Array<{
  task: MoonLlmTask;
  model: string;
  policy: TaskModelPolicy;
  resolved: ResolvedModel;
}> {
  return (Object.keys(TASK_MODEL_POLICIES) as MoonLlmTask[]).map((task) => ({
    task,
    model: resolveModelForTask(task),
    policy: TASK_MODEL_POLICIES[task],
    resolved: resolveModelForTaskDetailed(task),
  }));
}

/** Resolve tier → model (for experiments without binding to a task). */
export function resolveModelForTier(tier: ModelTier): string {
  if (modelEnvOverridesEnabled()) {
    const override = readEnvOverride(envKeyForTier(tier));
    if (override) {
      assertModelSpec(override);
      return override;
    }
  }
  const id = TIER_DEFAULT_MODEL[tier];
  assertModelSpec(id);
  return id;
}

/**
 * Resolve a model ID string to a LanguageModel.
 * Gateway models are the string ID (resolved by the AI Gateway). This is the
 * one place to return a provider instance if you add a direct backend.
 */
export function resolveLanguageModel(modelId: string): LanguageModel {
  return modelId;
}

/**
 * Resolve the LanguageModel for a Moon LLM task.
 * Use this instead of resolveModelForTask() at all generateText/streamText call sites.
 */
export function resolveLanguageModelForTask(task: MoonLlmTask): LanguageModel {
  return resolveLanguageModel(resolveModelForTask(task));
}
