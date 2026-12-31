import { moonQueue, alertsQueue } from "@/lib/jobs/queue";
import { domainPack } from "@/domain";
import { validateCronPattern } from "@/lib/jobs/cron-validation";
import type { DecisionSelfReportJobData } from "@/types";
import type { Queue } from "bullmq";

const DEFAULT_TIMEZONE = process.env.APP_TIMEZONE?.trim() || "UTC";

/**
 * Desired state for one repeatable schedule. `jobId` doubles as the BullMQ
 * repeat key, so registration is idempotent per key.
 */
interface DesiredSchedule {
  jobName: string;
  jobId: string;
  pattern: string;
  tz: string;
  payload: object;
}

/**
 * Reconcile a queue's job schedulers against the desired set.
 *
 * Uses the BullMQ job-scheduler API (5.16+): `upsertJobScheduler` updates a
 * schedule atomically when the cron/tz changes, unlike the legacy
 * `add(..., { repeat })` API where each iteration re-armed itself from the
 * options embedded in the iteration job, after a cron change the old chain
 * kept firing alongside the new one (observed in prod: health-report-daily
 * at both the old and new cron), and schedules deleted from the code kept
 * firing as ghosts (daily-core-workflow).
 *
 * Steps:
 *   1. remove schedulers that are no longer desired or whose cron/tz changed
 *      (covers code-deleted ghosts and legacy entries),
 *   2. upsert the desired schedulers (atomic create-or-update),
 *   3. sweep delayed iteration jobs (`repeat:<key>:<millis>`) that don't
 *      match their scheduler's tracked next run, those are orphans from a
 *      pre-upgrade chain (or from a removed scheduler) and would otherwise
 *      fire one more time on their old cron.
 */
function withValidatedCron(desired: DesiredSchedule[]): DesiredSchedule[] {
  return desired.map((d) => ({
    ...d,
    pattern: validateCronPattern(d.pattern, d.jobId),
  }));
}

async function reconcileQueueSchedules(
  queue: Queue,
  desired: DesiredSchedule[],
): Promise<void> {
  const validated = withValidatedCron(desired);
  const desiredByKey = new Map(validated.map((d) => [d.jobId, d]));

  // 1. Scheduler configs
  const existing = await queue.getJobSchedulers();
  for (const entry of existing) {
    const want = desiredByKey.get(entry.key);
    if (want && entry.pattern === want.pattern && entry.tz === want.tz)
      continue;
    await queue.removeJobScheduler(entry.key);
    console.log(
      `[Scheduler] Removed stale scheduler ${queue.name}/${entry.key} (${entry.pattern}, ${entry.tz})`,
    );
  }

  // 2. Upsert the desired schedulers
  for (const d of validated) {
    await queue.upsertJobScheduler(
      d.jobId,
      { pattern: d.pattern, tz: d.tz },
      { name: d.jobName, data: d.payload },
    );
    console.log(
      `[Scheduler] Upserted ${queue.name}/${d.jobName} (${d.pattern}, ${d.tz})`,
    );
  }

  // 3. Orphaned iterations: healthy = the millis in the job id equals the
  // scheduler's tracked next run. (Orphans are never the tracked iteration,
  // so job.remove()'s scheduler protection doesn't apply to them.)
  const nextByKey = new Map(
    (await queue.getJobSchedulers()).map((e) => [e.key, e.next]),
  );
  const delayed = await queue.getDelayed();
  for (const job of delayed) {
    const match = /^repeat:(.+):(\d+)$/.exec(job.id ?? "");
    if (!match) continue;
    const [, key, millis] = match;
    if (nextByKey.get(key) === Number(millis)) continue;
    await job.remove();
    console.log(
      `[Scheduler] Removed orphaned schedule iteration ${queue.name}/${job.id}`,
    );
  }
}

// ── Alert checks (declared in the domain pack) ──────────────────────

function alertSchedules(): DesiredSchedule[] {
  return (domainPack.alertChecks ?? []).map((check) => ({
    jobName: "run-alerts",
    jobId: `alert-check:${check.id}`,
    pattern: check.cron,
    tz: check.timezone ?? DEFAULT_TIMEZONE,
    payload: { checks: [check.id], triggeredAt: new Date().toISOString() },
  }));
}

// ── Decision self-report (Stage 1 Notice) ────────────────────────────

function decisionSelfReportSchedules(): DesiredSchedule[] {
  return [
    {
      jobName: "run-decision-self-report",
      jobId: "run-decision-self-report-repeatable",
      // Monday 08:30.
      pattern: process.env.DECISION_SELF_REPORT_CRON?.trim() || "30 8 * * 1",
      tz: DEFAULT_TIMEZONE,
      payload: {
        triggeredAt: new Date().toISOString(),
      } satisfies DecisionSelfReportJobData,
    },
  ];
}

// ── Sandbox Cleanup ───────────────────────────────────────────────────

function sandboxCleanupSchedule(): DesiredSchedule {
  return {
    jobName: "sandbox:cleanup",
    jobId: "sandbox-cleanup-repeatable",
    pattern: process.env.SANDBOX_CLEANUP_CRON?.trim() || "0 * * * *", // Every hour
    tz: "UTC",
    payload: { triggeredAt: new Date().toISOString() },
  };
}

// ── Bootstrap All Schedules ──────────────────────────────────────────

export async function ensureAllSchedules() {
  await Promise.all([
    reconcileQueueSchedules(alertsQueue, [
      ...alertSchedules(),
      ...decisionSelfReportSchedules(),
    ]),
    reconcileQueueSchedules(moonQueue, [sandboxCleanupSchedule()]),
  ]);
}
