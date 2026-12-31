/**
 * Central LLM client for Moon.
 *
 * All generateText / generateObject calls should go through this module so
 * AI Gateway prompt caching, cache breakpoints, and Langfuse metadata stay consistent.
 *
 * @see https://vercel.com/docs/ai-gateway/models-and-providers/automatic-caching
 */

import { generateObject, generateText, streamText } from "ai";
import type { MoonLlmTask } from "@/lib/ai/models/tasks";
import {
  annotateLlmResultSpan,
  buildMoonTelemetryMetadata,
  recordLlmOutcome,
  type MoonTelemetryInput,
} from "@/lib/ai/telemetry/llm-call";
import { resolveModelForTaskDetailed } from "@/lib/ai/models/resolve";

type GatewayProviderOptions = NonNullable<
  Parameters<typeof generateText>[0]["providerOptions"]
>;

function withGatewayCaching(
  model: Parameters<typeof generateText>[0]["model"],
  providerOptions?: GatewayProviderOptions,
): GatewayProviderOptions | undefined {
  // Direct provider instances are not routed through the AI Gateway, so gateway-specific options must not be attached.
  if (typeof model !== "string") return providerOptions;
  return {
    ...providerOptions,
    gateway: {
      caching: "auto",
      ...providerOptions?.gateway,
    },
  } as GatewayProviderOptions;
}

type GenerateTextParams = Parameters<typeof generateText>[0];
type GenerateObjectParams = Parameters<typeof generateObject>[0];

/**
 * Outer bound for a single non-streaming LLM completion. Without it the AI SDK
 * waits on undici's very long default headers timeout (and retries on top),
 * so a slow or unreachable gateway hangs the user's response instead of failing.
 * AbortSignal.timeout bounds the TOTAL call, retries included. Callers that pass
 * their own abortSignal (e.g. the best-effort skill match) keep it.
 */
const DEFAULT_LLM_TIMEOUT_MS =
  Number(process.env.MOON_LLM_TIMEOUT_MS) || 180_000;

export interface MoonLlmCallOptions {
  /** Maps to Langfuse functionId and model resolution metadata. */
  telemetry: MoonTelemetryInput;
}

function mergeTelemetry(
  options: GenerateTextParams | GenerateObjectParams,
  telemetry: MoonTelemetryInput,
): GenerateTextParams | GenerateObjectParams {
  const modelStr =
    typeof options.model === "string"
      ? options.model
      : (telemetry.model ?? telemetry.task)
        ? resolveModelForTaskDetailed(telemetry.task!).modelId
        : undefined;

  const metadata = buildMoonTelemetryMetadata({
    ...telemetry,
    model: modelStr,
  });

  const existing = options.experimental_telemetry;
  return {
    ...options,
    experimental_telemetry: {
      isEnabled: true,
      ...existing,
      functionId: telemetry.functionId,
      metadata: {
        ...metadata,
        ...(typeof existing?.metadata === "object" && existing.metadata !== null
          ? (existing.metadata as Record<string, string | number | boolean>)
          : {}),
      },
    },
  };
}

export async function moonGenerateText(
  options: GenerateTextParams & { telemetry?: MoonTelemetryInput },
) {
  const { telemetry, ...rest } = options;
  const merged = telemetry
    ? (mergeTelemetry(rest, telemetry) as GenerateTextParams)
    : rest;

  const modelId =
    typeof merged.model === "string"
      ? merged.model
      : telemetry?.task
        ? resolveModelForTaskDetailed(telemetry.task).modelId
        : "unknown";

  const resolved = telemetry?.task
    ? resolveModelForTaskDetailed(telemetry.task)
    : undefined;

  const result = await generateText({
    ...merged,
    providerOptions: withGatewayCaching(merged.model, merged.providerOptions),
    abortSignal:
      merged.abortSignal ?? AbortSignal.timeout(DEFAULT_LLM_TIMEOUT_MS),
  });

  if (telemetry) {
    await annotateLlmResultSpan(modelId, result);
    recordLlmOutcome(telemetry.functionId, modelId, resolved, result);
  }

  return result;
}

export async function moonGenerateObject(
  options: GenerateObjectParams & { telemetry?: MoonTelemetryInput },
) {
  const { telemetry, ...rest } = options;
  const merged = telemetry
    ? (mergeTelemetry(rest, telemetry) as GenerateObjectParams)
    : rest;

  const modelId =
    typeof merged.model === "string"
      ? merged.model
      : telemetry?.task
        ? resolveModelForTaskDetailed(telemetry.task).modelId
        : "unknown";

  const resolved = telemetry?.task
    ? resolveModelForTaskDetailed(telemetry.task)
    : undefined;

  const result = await generateObject({
    ...merged,
    providerOptions: withGatewayCaching(merged.model, merged.providerOptions),
    abortSignal:
      merged.abortSignal ?? AbortSignal.timeout(DEFAULT_LLM_TIMEOUT_MS),
  });

  if (telemetry) {
    await annotateLlmResultSpan(modelId, result);
    recordLlmOutcome(telemetry.functionId, modelId, resolved, result);
  }

  return result;
}

/**
 * Streaming variant of moonGenerateText. Applies the same gateway caching and
 * Langfuse telemetry as moonGenerateText, but for streaming responses.
 * Returns synchronously (the stream is lazy). Callers should pass onFinish
 * for usage tracking.
 *
 * Telemetry is merged inline (not via mergeTelemetry) because streamText's
 * onStepFinish callback type differs from generateText's and the shared helper
 * would produce a type mismatch.
 */
export function moonStreamText(
  options: Parameters<typeof streamText>[0] & {
    telemetry?: MoonTelemetryInput;
  },
) {
  const { telemetry, ...rest } = options;

  if (!telemetry) {
    return streamText({
      ...rest,
      providerOptions: withGatewayCaching(rest.model, rest.providerOptions),
      abortSignal:
        rest.abortSignal ?? AbortSignal.timeout(DEFAULT_LLM_TIMEOUT_MS),
    });
  }

  const modelStr =
    typeof rest.model === "string"
      ? rest.model
      : telemetry.task
        ? resolveModelForTaskDetailed(telemetry.task).modelId
        : undefined;

  const metadata = buildMoonTelemetryMetadata({
    ...telemetry,
    model: modelStr,
  });
  const existing = rest.experimental_telemetry;

  return streamText({
    ...rest,
    providerOptions: withGatewayCaching(rest.model, rest.providerOptions),
    abortSignal:
      rest.abortSignal ?? AbortSignal.timeout(DEFAULT_LLM_TIMEOUT_MS),
    experimental_telemetry: {
      isEnabled: true,
      ...existing,
      functionId: telemetry.functionId,
      metadata: {
        ...metadata,
        ...(typeof existing?.metadata === "object" && existing.metadata !== null
          ? (existing.metadata as Record<string, string | number | boolean>)
          : {}),
      },
    },
  });
}

export type { MoonLlmTask, MoonTelemetryInput };
