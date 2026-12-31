/**
 * Build Langfuse-ready telemetry for moonGenerateText / moonGenerateObject.
 */

import type { GenerateObjectResult, GenerateTextResult } from "ai";
import type { MoonLlmTask } from "@/lib/ai/models/tasks";
import {
  modelTelemetryMeta,
  resolveModelForTaskDetailed,
  type ResolvedModel,
} from "@/lib/ai/models/resolve";
import {
  buildUsageTelemetry,
  usageToLangfuseMetadata,
} from "@/lib/ai/telemetry/usage";
import { serializeDecisionTrace } from "@/lib/ai/telemetry/decision-trace";

export interface MoonTelemetryInput {
  functionId: string;
  task?: MoonLlmTask;
  model?: string;
  tracingCtx?: { userId?: string; sessionId?: string };
  extraMetadata?: Record<string, string | number | boolean>;
}

export function buildMoonTelemetryMetadata(
  input: MoonTelemetryInput,
): Record<string, string | number | boolean> {
  const resolved = input.task
    ? resolveModelForTaskDetailed(input.task)
    : undefined;
  const modelId = input.model ?? resolved?.modelId ?? "unknown";

  const meta: Record<string, string | number | boolean> = {
    moon_function_id: input.functionId,
    ...(input.tracingCtx?.userId
      ? { langfuseUserId: input.tracingCtx.userId }
      : {}),
    ...(input.tracingCtx?.sessionId
      ? { langfuseSessionId: input.tracingCtx.sessionId }
      : {}),
    ...(input.task ? modelTelemetryMeta(input.task) : { moon_model: modelId }),
    moon_decision_trace: serializeDecisionTrace(),
    ...input.extraMetadata,
  };

  if (resolved) {
    meta.moon_resolved_model = resolved.modelId;
  }

  return meta;
}

export async function annotateLlmResultSpan(
  modelId: string,
  result: Pick<GenerateTextResult<never, never>, "usage">,
): Promise<void> {
  if (!result.usage) return;

  const usageMeta = usageToLangfuseMetadata(
    buildUsageTelemetry(modelId, result.usage),
  );

  try {
    const api = await import("@opentelemetry/api");
    const span = api.trace.getActiveSpan();
    if (!span) return;
    for (const [key, value] of Object.entries(usageMeta)) {
      span.setAttribute(key, value);
    }
  } catch {
    // OTel API optional at runtime
  }
}

export function recordLlmOutcome(
  functionId: string,
  modelId: string,
  resolved: ResolvedModel | undefined,
  result: Pick<GenerateTextResult<never, never>, "usage" | "finishReason">,
): void {
  if (!result.usage) return;
  const usage = buildUsageTelemetry(modelId, result.usage);
  if (process.env.MOON_LLM_DEBUG === "true") {
    console.info(
      `[moon-llm] ${functionId} model=${modelId} finish=${result.finishReason} ` +
        `tokens in=${usage.inputTokens} out=${usage.outputTokens} ` +
        `cacheRead=${usage.cacheReadTokens} cacheWrite=${usage.cacheWriteTokens} ` +
        `est=$${usage.estimatedTotalUsd.toFixed(6)} ` +
        (resolved ? `reason=${resolved.resolutionReason}` : ""),
    );
  }
}

export type MoonGenerateObjectResult<T> = GenerateObjectResult<T>;
