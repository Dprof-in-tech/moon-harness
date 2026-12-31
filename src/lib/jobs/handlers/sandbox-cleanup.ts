/**
 * Sandbox cleanup job - stops idle sandbox VMs, deletes expired sessions and
 * orphaned VMs. Runs hourly (see repeatable.ts) and is a no-op when the
 * sandbox is not configured.
 */

import { createSessionManager, isSandboxConfigured } from "@/lib/sandbox";

export interface SandboxCleanupResult {
  skipped: boolean;
  idleStopped: string[];
  expiredDeleted: string[];
  orphansDeleted: string[];
}

/**
 * Run all cleanup tasks. Each step is isolated so one failure doesn't
 * prevent the others from running.
 */
export async function runSandboxCleanup(): Promise<SandboxCleanupResult> {
  if (!isSandboxConfigured()) {
    console.log("[sandbox-cleanup] Sandbox not configured; skipping");
    return {
      skipped: true,
      idleStopped: [],
      expiredDeleted: [],
      orphansDeleted: [],
    };
  }

  const sessionManager = createSessionManager();
  const result: SandboxCleanupResult = {
    skipped: false,
    idleStopped: [],
    expiredDeleted: [],
    orphansDeleted: [],
  };
  const errors: unknown[] = [];

  const step = async (
    label: string,
    run: () => Promise<string[]>,
  ): Promise<string[]> => {
    try {
      const cleaned = await run();
      console.log(
        cleaned.length
          ? `[sandbox-cleanup] ${label}: ${cleaned.length} → ${cleaned.join(", ")}`
          : `[sandbox-cleanup] ${label}: nothing to do`,
      );
      return cleaned;
    } catch (error) {
      console.error(`[sandbox-cleanup] ${label} failed:`, error);
      errors.push(error);
      return [];
    }
  };

  result.idleStopped = await step("idle sessions stopped", () =>
    sessionManager.cleanupIdleSessions(),
  );
  result.expiredDeleted = await step("expired sessions deleted", () =>
    sessionManager.cleanupExpiredSessions(),
  );
  result.orphansDeleted = await step("orphan VMs deleted", () =>
    sessionManager.cleanupOrphanVMs(),
  );

  if (errors.length) {
    // Surface to BullMQ so the job is marked failed and retried/visible.
    throw new Error(`[sandbox-cleanup] ${errors.length} step(s) failed`);
  }

  return result;
}
