/**
 * Streaming support answers, token deltas over SSE during generation.
 */

import { stepCountIs } from "ai";
import { moonStreamText } from "@/lib/ai/client";
import type { ChatStreamWriter } from "@/lib/chat/sse";
import {
  prepareSupportAnswer,
  supportSources,
  type AnswerSupportQueryInput,
  type SupportAnswerResult,
} from "./answer";

export async function streamSupportWebAnswer(
  input: AnswerSupportQueryInput,
  writer: ChatStreamWriter,
): Promise<SupportAnswerResult> {
  writer.send("status", { phase: "preparing", message: "Loading context…" });
  const prepared = await prepareSupportAnswer(input, (event) =>
    writer.send("tool_output", event),
  );
  writer.send("status", { phase: "answering" });

  const result = moonStreamText({
    model: prepared.model,
    system: prepared.system,
    messages: prepared.messages,
    ...(prepared.hasTools
      ? { tools: prepared.tools, stopWhen: stepCountIs(prepared.maxSteps) }
      : {}),
    telemetry: {
      functionId: "support-answer-stream",
      task: "support_web",
      tracingCtx: input.tracingCtx,
      extraMetadata: { channel: input.channel, hasTools: prepared.hasTools },
    },
  });

  for await (const part of result.fullStream) {
    if (part.type === "text-delta" && part.text) {
      writer.send("delta", { text: part.text });
    } else if (part.type === "tool-call") {
      writer.send("status", {
        phase: "tool",
        tool: part.toolName,
        message: `Using ${part.toolName.replace(/_/g, " ")}…`,
      });
    } else if (part.type === "error") {
      throw new Error(
        part.error instanceof Error ? part.error.message : String(part.error),
      );
    }
  }

  const toolCalls =
    (await result.steps)?.flatMap((s) => s.toolCalls ?? []) ?? [];
  return {
    answer: await result.text,
    sources: supportSources(
      toolCalls.map((c) => c.toolName),
      prepared.skillMatch.matched.map((s) => s.name),
    ),
    model: prepared.model,
    toolCallCount: toolCalls.length,
  };
}
