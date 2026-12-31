import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const kv = new Map<string, string>();
const recordIncidentOutcome = vi.fn();
const fromBundle = vi.fn();
const notifyMock = vi.fn();

vi.mock("@/lib/jobs/redis", () => ({
  redis: {
    get: async (key: string) => kv.get(key) ?? null,
    set: async (key: string, value: string, ...rest: unknown[]) => {
      if (rest.includes("NX") && kv.has(key)) return null;
      kv.set(key, value);
      return "OK";
    },
  },
}));

vi.mock("@/lib/memory", () => ({
  recordIncidentOutcome: (...args: unknown[]) => recordIncidentOutcome(...args),
  resolveSandboxFixPrProvenanceFromBundle: (...args: unknown[]) =>
    fromBundle(...args),
}));

vi.mock("@/lib/notify", () => ({
  notify: (...args: unknown[]) => notifyMock(...args),
}));

import {
  buildFixLoopPrUrl,
  handleGitHubWebhookEvent,
  notifySandboxDraftPr,
  processGitHubCheckSuiteEvent,
  resolveSandboxFixPrProvenance,
  storeSandboxFixPrProvenance,
  verifyGitHubWebhookSignature,
} from "./fix-pr";

const REPO = "acme/harness"; // allowlisted in vitest.config.ts
const PR_URL = buildFixLoopPrUrl(REPO, 7);

function suite(overrides: Record<string, unknown> = {}) {
  return {
    action: "completed",
    repository: { full_name: REPO },
    check_suite: {
      id: 99,
      conclusion: "failure",
      app: { name: "GitHub Actions", slug: "github-actions" },
      pull_requests: [{ number: 7 }],
      ...overrides,
    },
  };
}

beforeEach(() => {
  kv.clear();
  recordIncidentOutcome.mockReset();
  fromBundle.mockReset().mockResolvedValue(null);
  notifyMock.mockReset().mockResolvedValue({ delivered: true });
});

describe("verifyGitHubWebhookSignature", () => {
  it("accepts a valid sha256 signature and rejects others", () => {
    const body = '{"a":1}';
    const good =
      "sha256=" + createHmac("sha256", "s3cret").update(body).digest("hex");
    expect(verifyGitHubWebhookSignature(body, good, "s3cret")).toBe(true);
    expect(verifyGitHubWebhookSignature(body, good, "other")).toBe(false);
    expect(verifyGitHubWebhookSignature(body + " ", good, "s3cret")).toBe(
      false,
    );
    expect(verifyGitHubWebhookSignature(body, null, "s3cret")).toBe(false);
    expect(verifyGitHubWebhookSignature(body, "sha256=zz", "s3cret")).toBe(
      false,
    );
  });
});

describe("provenance", () => {
  it("stores and resolves by PR URL, ignoring case and trailing slash", async () => {
    await storeSandboxFixPrProvenance({
      userId: "u-1",
      entityId: "e-1",
      prUrl: PR_URL,
    });
    expect(
      await resolveSandboxFixPrProvenance(PR_URL.toUpperCase() + "/"),
    ).toMatchObject({ userId: "u-1", entityId: "e-1" });
  });

  it("falls back to the incident bundle", async () => {
    fromBundle.mockResolvedValue({ userId: "u-2", prUrl: PR_URL });
    expect(await resolveSandboxFixPrProvenance(PR_URL)).toMatchObject({
      userId: "u-2",
    });
  });
});

describe("notifySandboxDraftPr", () => {
  it("sends a sandbox.draft_pr notification", async () => {
    await notifySandboxDraftPr({
      userId: "u-1",
      repo: REPO,
      branch: "fix/x",
      prUrl: PR_URL,
    });
    expect(notifyMock.mock.calls[0][0]).toMatchObject({
      kind: "sandbox.draft_pr",
      userId: "u-1",
      data: { prUrl: PR_URL, branch: "fix/x" },
    });
  });
});

describe("processGitHubCheckSuiteEvent", () => {
  it("records the outcome and notifies once per check suite", async () => {
    await storeSandboxFixPrProvenance({
      userId: "u-1",
      entityId: "e-1",
      prUrl: PR_URL,
    });

    expect(await processGitHubCheckSuiteEvent(suite())).toEqual({
      handled: true,
      reason: "notified",
    });
    expect(recordIncidentOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: "e-1",
        userId: "u-1",
        kind: "sandbox_draft_pr_ci",
      }),
    );
    expect(notifyMock.mock.calls[0][0]).toMatchObject({
      kind: "sandbox.draft_pr_ci",
      data: { conclusion: "failure", checkSuiteId: 99 },
    });

    expect(await processGitHubCheckSuiteEvent(suite())).toEqual({
      handled: true,
      reason: "already_reported",
    });
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  it("ignores what it should not report", async () => {
    await storeSandboxFixPrProvenance({ userId: "u-1", prUrl: PR_URL });
    const reason = async (payload: unknown) =>
      (await processGitHubCheckSuiteEvent(payload as never)).reason;

    expect(await reason({ ...suite(), action: "requested" })).toBe(
      "ignored_action",
    );
    expect(
      await reason({ ...suite(), repository: { full_name: "evil/repo" } }),
    ).toBe("repo_not_allowlisted");
    expect(await reason(suite({ conclusion: "neutral" }))).toBe(
      "ignored_conclusion",
    );
    expect(await reason(suite({ app: { name: "Other CI" } }))).toBe(
      "ignored_check_app",
    );
    expect(await reason(suite({ pull_requests: [] }))).toBe("no_pull_request");
    expect(await reason(suite({ pull_requests: [{ number: 8 }] }))).toBe(
      "unknown_pr",
    );
    expect(notifyMock).not.toHaveBeenCalled();
  });
});

describe("handleGitHubWebhookEvent", () => {
  it("ignores unrelated events", async () => {
    expect(await handleGitHubWebhookEvent("push", {})).toEqual({
      handled: false,
      reason: "ignored_event",
    });
  });
});
