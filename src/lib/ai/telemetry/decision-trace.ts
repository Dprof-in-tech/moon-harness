/**
 * In-request decision tree for Langfuse / debugging.
 * Wrap top-level handlers with runWithDecisionTrace().
 *
 * On trace completion, derived fields are persisted to moon_decision_records
 * (second sink alongside Langfuse metadata via serializeDecisionTrace).
 */

import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { getStore } from "@/lib/store";

export type DecisionStep = {
  step: string;
  at: string;
  [key: string]: string | number | boolean | undefined;
};

export interface DecisionTraceContext {
  userId?: string;
  sessionId?: string;
}

export interface PersistedDecisionRow {
  trace_id: string;
  step: string;
  route: string | null;
  fallback_class: string | null;
  details: Record<string, string | number | boolean>;
  user_id: string | null;
  session_id: string | null;
  latency_ms: number | null;
  recorded_at: string;
}

/** Match Langfuse metadata cap in serializeDecisionTrace(). */
export const MAX_DECISION_TRACE_STEPS = 32;

const decisionStore = new AsyncLocalStorage<DecisionStep[]>();

const SESSION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bounded recovery / skip outcomes (analytics SQL regen paths). */
const ALLOWED_REASON_VALUES = new Set([
  "no_terms",
  "resolver_empty",
  "same_sql",
  "no_sql",
]);

/** Bounded fallback classes (routing / analytics handoff). */
const ALLOWED_FALLBACK_CLASS_VALUES = new Set(["cannot_answer"]);

/** Allowlisted detail keys — never persist prompts, SQL, or widened fragments. */
const ALLOWED_DETAIL_KEYS = new Set([
  "route",
  "source",
  "from",
  "fallback",
  "supportChannel",
  "channel",
  "namespace",
  "path",
  "model",
  "reason",
  "fallbackClass",
  "preRouted",
  "fromCache",
  "fromCannotAnswer",
  "hasSql",
  "hasTools",
  "hasBaseline",
  "hasSkills",
  "forceSql",
  "toolCallCount",
  "toolCount",
  "turns",
  "rowCount",
  "sqlLength",
  "retrySqlLength",
  "chunkCount",
  "ragChunks",
  "skillsMatched",
  "resolverCount",
  "schemaChars",
  "total",
]);

const STORE_PAGE_SIZE = 1000;

const STRING_CAPS: Record<string, number> = {
  fallbackClass: 32,
  model: 64,
  route: 32,
  source: 32,
  from: 32,
  fallback: 32,
  supportChannel: 32,
  channel: 32,
  namespace: 32,
  path: 64,
};

const DEFAULT_STRING_CAP = 64;

function isSessionUuid(value: string | undefined): value is string {
  return (
    typeof value === "string" && value.length > 0 && SESSION_UUID_RE.test(value)
  );
}

export function sanitizeDecisionDetails(
  details: Record<string, string | number | boolean | undefined>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined || !ALLOWED_DETAIL_KEYS.has(key)) continue;
    if (key === "reason") {
      if (typeof value === "string" && ALLOWED_REASON_VALUES.has(value)) {
        out.reason = value;
      }
      continue;
    }
    if (key === "fallbackClass") {
      if (
        typeof value === "string" &&
        ALLOWED_FALLBACK_CLASS_VALUES.has(value)
      ) {
        out.fallbackClass = value;
      }
      continue;
    }
    if (typeof value === "boolean" || typeof value === "number") {
      out[key] = value;
      continue;
    }
    const cap = STRING_CAPS[key] ?? DEFAULT_STRING_CAP;
    out[key] = value.slice(0, cap);
  }
  return out;
}

function deriveRoute(
  step: string,
  details: Record<string, string | number | boolean>,
): string | null {
  const route =
    (typeof details.route === "string" && details.route) ||
    (typeof details.source === "string" && details.source) ||
    (typeof details.from === "string" && details.from) ||
    null;
  return route ? route.slice(0, 32) : null;
}

function deriveFallbackClass(
  step: string,
  details: Record<string, string | number | boolean>,
): string | null {
  if (typeof details.fallbackClass === "string") {
    return details.fallbackClass.slice(0, 64);
  }
  if (step === "route_fallback_support" && typeof details.from === "string") {
    return `from_${details.from}`.slice(0, 64);
  }
  if (typeof details.fallback === "string") {
    return details.fallback.slice(0, 64);
  }
  return null;
}

export function buildPersistedDecisionRows(
  steps: DecisionStep[],
  ctx: DecisionTraceContext | undefined,
  traceId: string,
  latencyMs?: number,
): PersistedDecisionRow[] {
  return steps.map((step, index) => {
    const { step: name, at, ...rawDetails } = step;
    const details = sanitizeDecisionDetails(rawDetails);
    const isLast = index === steps.length - 1;
    return {
      trace_id: traceId,
      step: name,
      route: deriveRoute(name, details),
      fallback_class: deriveFallbackClass(name, details),
      details,
      user_id: ctx?.userId ?? null,
      session_id:
        ctx?.sessionId && isSessionUuid(ctx.sessionId) ? ctx.sessionId : null,
      latency_ms: isLast ? (latencyMs ?? null) : null,
      recorded_at: at,
    };
  });
}

export async function persistDecisionTrace(
  steps: DecisionStep[],
  ctx?: DecisionTraceContext,
  latencyMs?: number,
): Promise<void> {
  if (steps.length === 0) return;

  const traceId = randomUUID();
  const capped = steps.slice(-MAX_DECISION_TRACE_STEPS);
  const rows = buildPersistedDecisionRows(capped, ctx, traceId, latencyMs);
  const { error } = await getStore()
    .from("moon_decision_records")
    .insert(rows as unknown as Record<string, unknown>[]);
  if (error) {
    console.error("[decision-trace] persist failed:", error.message);
  }
}

function flushDecisionTrace(
  ctx?: DecisionTraceContext,
  startedAt?: number,
): void {
  const steps = getDecisionTrace();
  if (steps.length === 0) return;
  const latencyMs =
    startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;
  void persistDecisionTrace(steps, ctx, latencyMs).catch((err: unknown) => {
    console.error("[decision-trace] flush failed:", err);
  });
}

export function runWithDecisionTrace<T>(
  fn: () => Promise<T>,
  ctx?: DecisionTraceContext,
): Promise<T> {
  if (decisionStore.getStore()) {
    return fn();
  }
  const startedAt = Date.now();
  return decisionStore.run([], async () => {
    try {
      return await fn();
    } finally {
      flushDecisionTrace(ctx, startedAt);
    }
  });
}

export function recordDecision(
  step: string,
  details?: Record<string, string | number | boolean | undefined>,
): void {
  const trace = decisionStore.getStore();
  if (!trace) return;
  trace.push({
    step,
    at: new Date().toISOString(),
    ...details,
  });
}

export function getDecisionTrace(): DecisionStep[] {
  return decisionStore.getStore() ?? [];
}

/** JSON-safe blob for Langfuse metadata (size-capped). */
export function serializeDecisionTrace(
  maxSteps = MAX_DECISION_TRACE_STEPS,
): string {
  const steps = getDecisionTrace().slice(-maxSteps);
  return JSON.stringify(steps);
}

// ── Weekly rollup + self-report helpers ───────────────────────────────

export interface DecisionRollupRow {
  week_start: string;
  step: string;
  route: string;
  fallback_class: string;
  count: number;
}

export interface ToolFailureRow {
  provider: string;
  tool: string;
  count: number;
}

export function isoWeekStart(date: Date): string {
  const d = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  const day = d.getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

/** Page through a PostgREST range query until a short/empty page. */
export async function fetchStorePages<T>(
  fetchPage: (
    rangeFrom: number,
    rangeTo: number,
  ) => Promise<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await fetchPage(
      offset,
      offset + STORE_PAGE_SIZE - 1,
    );
    if (error) {
      throw new Error(error.message);
    }
    const page = data ?? [];
    rows.push(...page);
    if (page.length < STORE_PAGE_SIZE) break;
    offset += STORE_PAGE_SIZE;
  }
  return rows;
}

export function previousIsoWeekRange(now = new Date()): {
  weekStart: string;
  weekEnd: string;
} {
  const thisMonday = isoWeekStart(now);
  const weekEnd = new Date(`${thisMonday}T00:00:00.000Z`);
  const weekStart = new Date(weekEnd);
  weekStart.setUTCDate(weekStart.getUTCDate() - 7);
  return {
    weekStart: weekStart.toISOString().slice(0, 10),
    weekEnd: thisMonday,
  };
}

export function aggregateDecisionRollups(
  rows: Array<{
    step: string;
    route: string | null;
    fallback_class: string | null;
  }>,
): DecisionRollupRow[] {
  const counts = new Map<string, DecisionRollupRow>();
  for (const row of rows) {
    const route = row.route ?? "";
    const fallback = row.fallback_class ?? "";
    const key = `${row.step}\0${route}\0${fallback}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, {
        week_start: "",
        step: row.step,
        route,
        fallback_class: fallback,
        count: 1,
      });
    }
  }
  return [...counts.values()];
}

export function formatDecisionSelfReport(input: {
  weekStart: string;
  weekEnd: string;
  rollups: DecisionRollupRow[];
  toolFailures: ToolFailureRow[];
}): string {
  const { weekStart, weekEnd, rollups, toolFailures } = input;
  const byStep = (step: string) =>
    rollups.filter((r) => r.step === step).reduce((s, r) => s + r.count, 0);

  const postgresFallbacks = rollups
    .filter(
      (r) =>
        r.step === "route_fallback_support" &&
        (r.fallback_class === "from_postgres" || r.route === "postgres"),
    )
    .reduce((s, r) => s + r.count, 0);

  const sqlRegenStarts =
    byStep("sql_zero_row_recovery_start") +
    byStep("sql_volume_breakdown_recovery_start");
  const sqlRegenSuccess =
    byStep("sql_zero_row_recovery_success") +
    byStep("sql_volume_breakdown_recovery_success");
  const sqlRegenFailed =
    byStep("sql_zero_row_recovery_failed") +
    byStep("sql_volume_breakdown_recovery_failed");

  const clarificationLoops =
    byStep("route_question_unrecognized") + byStep("sql_meta_follow_up");

  const lines = [
    `*Moon decision self-report* (${weekStart} → ${weekEnd})`,
    "_Judgment about Moon (routing/SQL fallbacks), not judgment by Moon._",
    "",
    `*Postgres → support fallbacks:* ${postgresFallbacks}`,
    `*SQL regeneration:* ${sqlRegenStarts} starts, ${sqlRegenSuccess} success, ${sqlRegenFailed} failed`,
    `*Clarification loops:* ${clarificationLoops} (unrecognized route + SQL-meta follow-ups)`,
  ];

  if (toolFailures.length > 0) {
    lines.push("", "*Connected-source tool failures:*");
    for (const row of toolFailures.slice(0, 8)) {
      lines.push(`• ${row.provider}/${row.tool}: ${row.count}`);
    }
    if (toolFailures.length > 8) {
      lines.push(`_…and ${toolFailures.length - 8} more_`);
    }
  } else {
    lines.push("", "*Connected-source tool failures:* none recorded");
  }

  const topSteps = [...rollups]
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)
    .map((r) => {
      const route = r.route ? `/${r.route}` : "";
      const fb = r.fallback_class ? ` (${r.fallback_class})` : "";
      return `• ${r.step}${route}${fb}: ${r.count}`;
    });
  if (topSteps.length > 0) {
    lines.push("", "*Top decision steps:*", ...topSteps);
  }

  return lines.join("\n");
}

export async function rollupAndPurgeDecisionRecords(
  weekStart: string,
  weekEnd: string,
): Promise<{ rollupCount: number; purged: number }> {
  const client = getStore();
  const recordedFrom = `${weekStart}T00:00:00.000Z`;
  const recordedTo = `${weekEnd}T00:00:00.000Z`;

  const rawRows = await fetchStorePages(async (rangeFrom, rangeTo) =>
    client
      .from("moon_decision_records")
      .select("step, route, fallback_class")
      .gte("recorded_at", recordedFrom)
      .lt("recorded_at", recordedTo)
      .range(rangeFrom, rangeTo),
  ).catch((err: unknown) => {
    throw new Error(`decision rollup read failed: ${(err as Error).message}`);
  });

  const rollups = aggregateDecisionRollups(
    rawRows as Array<{
      step: string;
      route: string | null;
      fallback_class: string | null;
    }>,
  ).map((r) => ({
    ...r,
    week_start: weekStart,
  }));

  if (rollups.length > 0) {
    const { error: upsertError } = await client
      .from("moon_decision_rollup_weekly")
      .upsert(rollups, {
        onConflict: "week_start,step,route,fallback_class",
      });
    if (upsertError) {
      throw new Error(`decision rollup upsert failed: ${upsertError.message}`);
    }
  }

  const expiresBefore = new Date().toISOString();
  let purged = 0;
  for (;;) {
    const { data: purgedRows, error: purgeError } = await client
      .from("moon_decision_records")
      .delete()
      .lt("expires_at", expiresBefore)
      .select("id")
      .range(0, STORE_PAGE_SIZE - 1);
    if (purgeError) {
      throw new Error(`decision purge failed: ${purgeError.message}`);
    }
    const batch = purgedRows ?? [];
    purged += batch.length;
    if (batch.length < STORE_PAGE_SIZE) break;
  }

  return { rollupCount: rollups.length, purged };
}

export async function fetchWeeklyToolFailures(
  weekStart: string,
  weekEnd: string,
): Promise<ToolFailureRow[]> {
  const client = getStore();
  const createdFrom = `${weekStart}T00:00:00.000Z`;
  const createdTo = `${weekEnd}T00:00:00.000Z`;

  const rows = await fetchStorePages<{ properties: unknown }>(
    async (rangeFrom, rangeTo) =>
      client
        .from("events")
        .select("properties")
        .eq("event", "tool_failed")
        .gte("created_at", createdFrom)
        .lt("created_at", createdTo)
        .range(rangeFrom, rangeTo),
  ).catch((err: unknown) => {
    throw new Error(`tool failure query failed: ${(err as Error).message}`);
  });

  const counts = new Map<string, ToolFailureRow>();
  for (const row of rows) {
    const props = row.properties as Record<string, unknown> | null;
    const provider = String(props?.provider ?? "unknown").slice(0, 32);
    const tool = String(props?.tool ?? "unknown").slice(0, 64);
    const key = `${provider}\0${tool}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { provider, tool, count: 1 });
    }
  }

  return [...counts.values()].sort((a, b) => b.count - a.count);
}
