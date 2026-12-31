/**
 * Tools exposed to external agents over MCP. Keep each tool small and
 * declarative; business logic lives in the modules they call.
 */

import { z } from "zod";
import { handleMoonQuery } from "@/lib/moon/handle-query";
import type { McpPrincipal } from "@/lib/mcp/auth";
import { isSourceConfigured, listSources } from "@/lib/sources/registry";

export interface McpToolContext {
  principal: McpPrincipal;
}

export interface McpToolDefinition<TSchema extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  schema: TSchema;
  /** Hint for clients: true when the tool only reads. */
  readOnly: boolean;
  handler: (params: z.infer<TSchema>, ctx: McpToolContext) => Promise<unknown>;
}

function defineTool<TSchema extends z.ZodObject>(
  definition: McpToolDefinition<TSchema>,
): McpToolDefinition {
  return definition as unknown as McpToolDefinition;
}

export const mcpTools: McpToolDefinition[] = [
  defineTool({
    name: "ask",
    description:
      "Ask a question in natural language. The harness routes it once: data questions are answered with read-only SQL or an API lookup against a configured data source; everything else is answered from the knowledge base. Returns the answer, and the SQL that ran when there was one.",
    readOnly: true,
    schema: z.object({
      question: z.string().min(1).describe("The question to answer."),
      history: z
        .array(
          z.object({
            role: z.enum(["user", "assistant"]),
            content: z.string(),
          }),
        )
        .max(20)
        .optional()
        .describe("Earlier turns of this conversation, oldest first."),
      session_id: z
        .string()
        .optional()
        .describe("Stable id for this conversation, used for follow-ups."),
    }),
    handler: async ({ question, history, session_id }, { principal }) => {
      const outcome = await handleMoonQuery({
        query: question,
        history: history ?? [],
        supportChannel: "mcp",
        tracingCtx: {
          userId: principal.kind === "user" ? principal.userId : undefined,
          sessionId: session_id,
        },
      });
      if (outcome.kind === "support") {
        return {
          kind: "knowledge",
          answer: outcome.result.answer,
          sources: outcome.result.sources,
        };
      }
      return {
        kind: "data",
        answer: outcome.result.response,
        sql: outcome.result.sql,
        rowCount: outcome.result.rowCount ?? null,
        error: outcome.result.error ?? null,
      };
    },
  }),

  defineTool({
    name: "list_sources",
    description:
      "List the data sources this deployment can answer questions from, and whether each is configured.",
    readOnly: true,
    schema: z.object({}),
    handler: async () => ({
      sources: listSources().map((source) => ({
        id: source.id,
        kind: source.kind,
        description: source.routeDescription,
        configured: isSourceConfigured(source),
      })),
    }),
  }),
];
