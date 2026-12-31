import type { GatewayModelId } from "./registry";

/**
 * Every LLM call site in Moon maps to an MoonLlmTask.
 * Add a task here before calling resolveModelForTask().
 */
export type MoonLlmTask =
  | "route_question"
  | "sql_generation"
  | "result_analysis"
  | "integration_analysis"
  | "support_web"
  | "skill_match";

export interface TaskModelPolicy {
  task: MoonLlmTask;
  description: string;
  /** Default gateway model when no env override is set */
  defaultModel: GatewayModelId;
  /** Requires reliable tool calling */
  requiresTools?: boolean;
  /** Requires JSON / generateObject */
  requiresStructuredOutput?: boolean;
}

/**
 * Default task → model mapping (cost-aware).
 * Override per task: MOON_MODEL_<TASK>=deepseek/deepseek-v4-flash
 * Override per tier:  MOON_MODEL_TIER_ULTRA_FAST=google/gemma-4-26b-a4b-it
 */
export const TASK_MODEL_POLICIES: Record<MoonLlmTask, TaskModelPolicy> = {
  route_question: {
    task: "route_question",
    description: "Classify user question → a data source or the support agent",
    defaultModel: "deepseek/deepseek-v4-flash",
  },
  skill_match: {
    task: "skill_match",
    description: "Match user question to skill indices",
    defaultModel: "deepseek/deepseek-v4-flash",
  },
  result_analysis: {
    task: "result_analysis",
    description: "Format SQL result rows into an answer",
    defaultModel: "deepseek/deepseek-v4-flash",
  },
  integration_analysis: {
    task: "integration_analysis",
    description: "Format API-source data into an answer",
    defaultModel: "deepseek/deepseek-v4-flash",
  },
  sql_generation: {
    task: "sql_generation",
    description: "NL → PostgreSQL SELECT for a SQL source",
    defaultModel: "deepseek/deepseek-v4-pro",
  },
  support_web: {
    task: "support_web",
    description: "Knowledge answers, with memory and sandbox tools",
    defaultModel: "anthropic/claude-sonnet-4.6",
    requiresTools: true,
  },
};
