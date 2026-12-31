/**
 * Runs the alert checks declared in the domain pack.
 *
 * A check that triggers sends one notification, then stays quiet for its
 * cooldown. A check that throws is reported in the result and never stops the
 * other checks.
 */

import type {
  AlertCheckContext,
  AlertCheckDefinition,
} from "@/lib/domain-pack/types";

export interface AlertRunnerDeps {
  isCoolingDown: (checkId: string) => Promise<boolean>;
  setCooldown: (checkId: string, ttlSeconds: number) => Promise<void>;
  /** Deliver a notification. Throwing marks the check as failed. */
  send: (message: string, check: AlertCheckDefinition) => Promise<void>;
  query: AlertCheckContext["query"];
  now?: () => Date;
}

export interface AlertRunEntry {
  triggered: boolean;
  /** "cooldown" | "skipped" | "no_message" when relevant. */
  reason?: string;
  error?: string;
  data?: Record<string, unknown>;
}

export const DEFAULT_ALERT_COOLDOWN_SECONDS = 60 * 60;

export async function runAlertChecks(
  checks: AlertCheckDefinition[],
  deps: AlertRunnerDeps,
  /** When set, only these check ids run. */
  only?: string[],
): Promise<Record<string, AlertRunEntry>> {
  const selected = only ? new Set(only) : null;

  const entries = await Promise.all(
    checks.map(async (check): Promise<[string, AlertRunEntry]> => {
      if (selected && !selected.has(check.id)) {
        return [check.id, { triggered: false, reason: "skipped" }];
      }
      try {
        if (await deps.isCoolingDown(check.id)) {
          return [check.id, { triggered: false, reason: "cooldown" }];
        }

        const outcome = await check.run({
          now: deps.now?.() ?? new Date(),
          query: deps.query,
        });
        if (!outcome.triggered) {
          return [check.id, { triggered: false, data: outcome.data }];
        }
        if (!outcome.message?.trim()) {
          return [
            check.id,
            { triggered: true, reason: "no_message", data: outcome.data },
          ];
        }

        await deps.send(outcome.message, check);
        await deps.setCooldown(
          check.id,
          check.cooldownSeconds ?? DEFAULT_ALERT_COOLDOWN_SECONDS,
        );
        return [check.id, { triggered: true, data: outcome.data }];
      } catch (error) {
        return [
          check.id,
          {
            triggered: false,
            error: error instanceof Error ? error.message : String(error),
          },
        ];
      }
    }),
  );

  return Object.fromEntries(entries);
}
