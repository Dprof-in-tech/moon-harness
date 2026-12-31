/**
 * Alert job handler: runs the domain pack's alert checks and notifies
 * only when a check finds something. Redis cooldowns stop a check from
 * re-notifying inside its window.
 */

import { domainPack } from "@/domain";
import { runAlertChecks } from "@/lib/alerts/runner";
import { getStore } from "@/lib/store";
import { redis } from "@/lib/jobs/redis";
import { isNotifierConfigured, notify } from "@/lib/notify";
import { getSqlSource } from "@/lib/sources/registry";
import {
  type DecisionRollupRow,
  fetchWeeklyToolFailures,
  formatDecisionSelfReport,
  previousIsoWeekRange,
  rollupAndPurgeDecisionRecords,
} from "@/lib/ai/telemetry/decision-trace";
import {
  purgeExpiredCaseNotes,
  purgeExpiredIncidentOutcomes,
} from "@/lib/memory";
import type {
  AlertJobData,
  DecisionSelfReportJobData,
  JobResult,
} from "@/types";

const COOLDOWN_PREFIX = "moon:alert:cooldown:";

export async function processAlerts(
  jobId: string,
  data: AlertJobData,
): Promise<JobResult> {
  const checks = domainPack.alertChecks ?? [];
  if (checks.length === 0) {
    return { success: true, message: "No alert checks declared" };
  }

  if (!isNotifierConfigured()) {
    console.warn("[alerts] No notifier configured, alerts disabled");
    return { success: true, message: "No notifier configured, skipped" };
  }

  console.log(
    `[alerts:${jobId}] Running checks: ${(data.checks ?? checks.map((c) => c.id)).join(", ")}`,
  );

  const summary = await runAlertChecks(
    checks,
    {
      isCoolingDown: async (id) =>
        (await redis.get(`${COOLDOWN_PREFIX}${id}`)) !== null,
      setCooldown: async (id, ttl) => {
        await redis.set(`${COOLDOWN_PREFIX}${id}`, "1", "EX", ttl);
      },
      send: async (message, check) => {
        const result = await notify({
          kind: "alert",
          title: `Alert: ${check.id}`,
          text: message,
          data: { checkId: check.id },
        });
        if (!result.delivered)
          throw new Error(result.reason ?? "not delivered");
      },
      query: async (sourceId, sql, params = []) => {
        const source = getSqlSource(sourceId);
        if (!source) throw new Error(`Unknown SQL source "${sourceId}"`);
        // Pack-authored SQL is trusted; the pool is still read-only.
        return source.query(sql, params, true);
      },
    },
    data.checks,
  );

  console.log(`[alerts:${jobId}] Done:`, JSON.stringify(summary));
  return { success: true, data: summary };
}

// ── Weekly decision self-report ───────────────────────────────────────

export async function processDecisionSelfReport(
  jobId: string,
  data: DecisionSelfReportJobData,
): Promise<JobResult> {
  const anchor = new Date(data.triggeredAt);
  const { weekStart, weekEnd } = previousIsoWeekRange(
    Number.isNaN(anchor.getTime()) ? new Date() : anchor,
  );
  console.log(
    `[decision-report:${jobId}] Building self-report for ${weekStart} → ${weekEnd}…`,
  );

  const { rollupCount, purged } = await rollupAndPurgeDecisionRecords(
    weekStart,
    weekEnd,
  );
  const outcomesPurged = await purgeExpiredIncidentOutcomes();
  const caseNotesPurged = await purgeExpiredCaseNotes();

  if (!isNotifierConfigured()) {
    console.warn(
      `[decision-report:${jobId}] No notifier configured; rollup/purge done, report skipped`,
    );
    return {
      success: true,
      message: "No notifier configured, rollup and purge completed",
      data: {
        weekStart,
        rollupCount,
        purged,
        outcomesPurged,
        caseNotesPurged,
        reported: false,
      },
    };
  }

  const toolFailures = await fetchWeeklyToolFailures(weekStart, weekEnd);

  const { data: rollupRows, error: rollupReadError } = await getStore()
    .from("moon_decision_rollup_weekly")
    .select("week_start, step, route, fallback_class, count")
    .eq("week_start", weekStart);
  if (rollupReadError) {
    throw new Error(`decision rollup read failed: ${rollupReadError.message}`);
  }

  const message = formatDecisionSelfReport({
    weekStart,
    weekEnd,
    rollups: (rollupRows ?? []) as DecisionRollupRow[],
    toolFailures,
  });

  const delivery = await notify({
    kind: "report",
    title: `Weekly decision report (${weekStart} to ${weekEnd})`,
    text: message,
    data: { weekStart, weekEnd },
  });

  console.log(
    `[decision-report:${jobId}] Posted (${rollupCount} rollup keys, purged ${purged} decision + ${outcomesPurged} outcome + ${caseNotesPurged} case-note rows)`,
  );
  return {
    success: true,
    message: delivery.delivered
      ? "Decision self-report sent"
      : `Decision self-report not delivered: ${delivery.reason}`,
    data: {
      weekStart,
      rollupCount,
      purged,
      outcomesPurged,
      caseNotesPurged,
      toolFailureKinds: toolFailures.length,
      reported: delivery.delivered,
    },
  };
}
