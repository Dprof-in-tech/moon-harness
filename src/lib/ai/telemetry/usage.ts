/**
 * Token usage, prompt-cache metrics, and cost estimates for Langfuse.
 */

import type { LanguageModelUsage } from "ai";
import {
  assertModelSpec,
  type GatewayModelSpec,
} from "@/lib/ai/models/registry";

export interface LlmUsageTelemetry {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  noCacheInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedInputUsd: number;
  estimatedOutputUsd: number;
  estimatedCacheReadUsd: number;
  estimatedCacheWriteUsd: number;
  estimatedTotalUsd: number;
}

/** Anthropic-style cache pricing approximation (read ~10% of input, write ~125% of input). */
const CACHE_READ_INPUT_MULTIPLIER = 0.1;
const CACHE_WRITE_INPUT_MULTIPLIER = 1.25;

export function estimateUsageCostUsd(
  usage: LanguageModelUsage | undefined,
  spec: GatewayModelSpec,
): Pick<
  LlmUsageTelemetry,
  | "estimatedInputUsd"
  | "estimatedOutputUsd"
  | "estimatedCacheReadUsd"
  | "estimatedCacheWriteUsd"
  | "estimatedTotalUsd"
> {
  const inputPerM = spec.inputPerM;
  const outputPerM = spec.outputPerM;
  const noCache =
    usage?.inputTokenDetails?.noCacheTokens ?? usage?.inputTokens ?? 0;
  const cacheRead =
    usage?.inputTokenDetails?.cacheReadTokens ?? usage?.cachedInputTokens ?? 0;
  const cacheWrite = usage?.inputTokenDetails?.cacheWriteTokens ?? 0;
  const output = usage?.outputTokens ?? 0;

  const estimatedInputUsd = (noCache / 1_000_000) * inputPerM;
  const estimatedCacheReadUsd =
    (cacheRead / 1_000_000) * inputPerM * CACHE_READ_INPUT_MULTIPLIER;
  const estimatedCacheWriteUsd =
    (cacheWrite / 1_000_000) * inputPerM * CACHE_WRITE_INPUT_MULTIPLIER;
  const estimatedOutputUsd = (output / 1_000_000) * outputPerM;

  return {
    estimatedInputUsd,
    estimatedOutputUsd,
    estimatedCacheReadUsd,
    estimatedCacheWriteUsd,
    estimatedTotalUsd:
      estimatedInputUsd +
      estimatedCacheReadUsd +
      estimatedCacheWriteUsd +
      estimatedOutputUsd,
  };
}

export function buildUsageTelemetry(
  modelId: string,
  usage: LanguageModelUsage | undefined,
): LlmUsageTelemetry {
  const spec = assertModelSpec(modelId);
  const costs = estimateUsageCostUsd(usage, spec);
  const noCacheInputTokens =
    usage?.inputTokenDetails?.noCacheTokens ?? usage?.inputTokens ?? 0;
  const cacheReadTokens =
    usage?.inputTokenDetails?.cacheReadTokens ?? usage?.cachedInputTokens ?? 0;
  const cacheWriteTokens = usage?.inputTokenDetails?.cacheWriteTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;

  return {
    modelId,
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens,
    totalTokens: usage?.totalTokens ?? 0,
    noCacheInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...costs,
  };
}

/** Flat string map for Langfuse experimental_telemetry.metadata */
export function usageToLangfuseMetadata(
  telemetry: LlmUsageTelemetry,
): Record<string, string | number> {
  return {
    moon_model: telemetry.modelId,
    moon_input_tokens: telemetry.inputTokens,
    moon_output_tokens: telemetry.outputTokens,
    moon_total_tokens: telemetry.totalTokens,
    moon_no_cache_input_tokens: telemetry.noCacheInputTokens,
    moon_cache_read_tokens: telemetry.cacheReadTokens,
    moon_cache_write_tokens: telemetry.cacheWriteTokens,
    moon_estimated_input_usd: roundUsd(telemetry.estimatedInputUsd),
    moon_estimated_output_usd: roundUsd(telemetry.estimatedOutputUsd),
    moon_estimated_cache_read_usd: roundUsd(telemetry.estimatedCacheReadUsd),
    moon_estimated_cache_write_usd: roundUsd(telemetry.estimatedCacheWriteUsd),
    moon_estimated_total_usd: roundUsd(telemetry.estimatedTotalUsd),
  };
}

function roundUsd(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}
