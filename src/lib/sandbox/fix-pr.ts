/**
 * Fix-loop draft PRs: remember which user and incident a PR belongs to, tell
 * people when one opens, and record its CI result when GitHub reports it.
 */

import { createHash, createHmac, timingSafeEqual } from "crypto";
import { redis } from "@/lib/jobs/redis";
import {
  recordIncidentOutcome,
  resolveSandboxFixPrProvenanceFromBundle,
} from "@/lib/memory";
import { notify, type NotifyResult } from "@/lib/notify";
import { getFixLoopRepoAllowlist } from "@/lib/sandbox/config";

const PROVENANCE_PREFIX = "moon:sandbox-fix-pr-provenance:";
const CI_SEEN_PREFIX = "moon:sandbox-fix-pr-ci:";
/** Match the incident bundle TTL (~90 days). */
const TTL_SECONDS = 90 * 24 * 60 * 60;

export interface SandboxFixPrProvenance {
  userId: string;
  chatSessionId?: string;
  entityId?: string;
  prUrl: string;
}

export interface GitHubWebhookHandlerResult {
  handled: boolean;
  reason?: string;
  status?: number;
}

function prDigest(prUrl: string): string {
  const normalized = prUrl.trim().replace(/\/+$/, "").toLowerCase();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/** Persist PR → user/incident so a later CI webhook can be attributed. */
export async function storeSandboxFixPrProvenance(
  input: SandboxFixPrProvenance,
): Promise<void> {
  try {
    await redis.set(
      `${PROVENANCE_PREFIX}${prDigest(input.prUrl)}`,
      JSON.stringify({
        userId: input.userId,
        chatSessionId: input.chatSessionId ?? null,
        entityId: input.entityId ?? null,
        prUrl: input.prUrl,
      }),
      "EX",
      TTL_SECONDS,
    );
  } catch (err) {
    console.warn(
      "[sandbox] storeSandboxFixPrProvenance failed:",
      (err as Error).message,
    );
  }
}

export async function resolveSandboxFixPrProvenance(
  prUrl: string,
): Promise<SandboxFixPrProvenance | null> {
  try {
    const raw = await redis.get(`${PROVENANCE_PREFIX}${prDigest(prUrl)}`);
    if (raw) {
      const parsed = JSON.parse(raw) as {
        userId?: string;
        chatSessionId?: string | null;
        entityId?: string | null;
        prUrl?: string;
      };
      if (parsed.userId) {
        return {
          userId: parsed.userId,
          chatSessionId: parsed.chatSessionId ?? undefined,
          entityId: parsed.entityId ?? undefined,
          prUrl: parsed.prUrl ?? prUrl,
        };
      }
    }
  } catch (err) {
    console.warn(
      "[sandbox] resolveSandboxFixPrProvenance failed:",
      (err as Error).message,
    );
  }
  return resolveSandboxFixPrProvenanceFromBundle(prUrl);
}

/** Tell people a draft PR opened. Never affects whether the PR succeeded. */
export async function notifySandboxDraftPr(input: {
  userId: string;
  chatSessionId?: string;
  entityId?: string;
  repo: string;
  branch: string;
  prUrl: string;
}): Promise<NotifyResult> {
  return notify({
    kind: "sandbox.draft_pr",
    title: "Draft fix-loop PR opened",
    text: [
      "Needs human review. Do not merge automatically.",
      `PR: ${input.prUrl}`,
      `Branch: ${input.branch}`,
      `Repo: ${input.repo}`,
    ].join("\n"),
    userId: input.userId,
    data: {
      prUrl: input.prUrl,
      branch: input.branch,
      repo: input.repo,
      entityId: input.entityId ?? null,
      chatSessionId: input.chatSessionId ?? null,
    },
  });
}

export function verifyGitHubWebhookSignature(
  payload: string,
  signatureHeader: string | null | undefined,
  secret: string,
): boolean {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const digest = Buffer.from(signatureHeader.slice("sha256=".length), "hex");
  const expected = createHmac("sha256", secret).update(payload).digest();
  if (digest.length !== expected.length) return false;
  return timingSafeEqual(new Uint8Array(digest), new Uint8Array(expected));
}

const REPORTED_CONCLUSIONS = new Set([
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
]);

interface GitHubCheckSuitePayload {
  action?: string;
  repository?: { full_name?: string };
  check_suite?: {
    id?: number;
    conclusion?: string | null;
    app?: { name?: string; slug?: string };
    pull_requests?: Array<{ number?: number }>;
  };
}

export function buildFixLoopPrUrl(
  repoFullName: string,
  prNumber: number,
): string {
  return `https://github.com/${repoFullName}/pull/${prNumber}`;
}

export async function processGitHubCheckSuiteEvent(
  payload: GitHubCheckSuitePayload,
): Promise<GitHubWebhookHandlerResult> {
  if (payload.action !== "completed") {
    return { handled: false, reason: "ignored_action" };
  }

  const repo = payload.repository?.full_name;
  if (!repo || !getFixLoopRepoAllowlist().includes(repo.toLowerCase())) {
    return { handled: false, reason: "repo_not_allowlisted" };
  }

  const suite = payload.check_suite;
  const checkSuiteId = suite?.id;
  const conclusion = suite?.conclusion;
  if (checkSuiteId == null || !conclusion) {
    return { handled: false, reason: "incomplete_check_suite" };
  }
  if (!REPORTED_CONCLUSIONS.has(conclusion)) {
    return { handled: false, reason: "ignored_conclusion" };
  }
  if (
    suite.app?.name !== "GitHub Actions" &&
    suite.app?.slug !== "github-actions"
  ) {
    return { handled: false, reason: "ignored_check_app" };
  }

  const prNumber = suite.pull_requests?.find(
    (pr) => typeof pr.number === "number",
  )?.number;
  if (prNumber == null) return { handled: false, reason: "no_pull_request" };

  const prUrl = buildFixLoopPrUrl(repo, prNumber);
  const provenance = await resolveSandboxFixPrProvenance(prUrl);
  if (!provenance) return { handled: false, reason: "unknown_pr" };

  // GitHub redelivers; report each check suite once.
  try {
    const claimed = await redis.set(
      `${CI_SEEN_PREFIX}${prDigest(prUrl)}:${checkSuiteId}`,
      "1",
      "EX",
      TTL_SECONDS,
      "NX",
    );
    if (claimed !== "OK") return { handled: true, reason: "already_reported" };
  } catch (err) {
    console.warn(
      "[sandbox] CI idempotency check failed:",
      (err as Error).message,
    );
  }

  if (provenance.entityId) {
    try {
      await recordIncidentOutcome({
        entityId: provenance.entityId,
        userId: provenance.userId,
        kind: "sandbox_draft_pr_ci",
        summary: `CI ${conclusion}`,
        payload: {
          conclusion,
          pr_url: prUrl,
          check_suite_id: checkSuiteId,
        },
      });
    } catch (err) {
      console.warn(
        "[sandbox] sandbox_draft_pr_ci outcome failed:",
        (err as Error).message,
      );
    }
  }

  const result = await notify({
    kind: "sandbox.draft_pr_ci",
    title: `CI ${conclusion.replace(/_/g, " ")} on draft fix-loop PR`,
    text: [
      "Needs human review. Do not merge automatically.",
      `PR: ${prUrl}`,
      `Conclusion: ${conclusion}`,
    ].join("\n"),
    userId: provenance.userId,
    data: {
      prUrl,
      conclusion,
      checkSuiteId,
      entityId: provenance.entityId ?? null,
      chatSessionId: provenance.chatSessionId ?? null,
    },
  });

  return { handled: true, reason: result.delivered ? "notified" : "recorded" };
}

export async function handleGitHubWebhookEvent(
  event: string,
  payload: unknown,
): Promise<GitHubWebhookHandlerResult> {
  if (event === "check_suite") {
    return processGitHubCheckSuiteEvent(payload as GitHubCheckSuitePayload);
  }
  return { handled: false, reason: "ignored_event" };
}
