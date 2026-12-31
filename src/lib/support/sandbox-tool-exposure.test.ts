/**
 * Sandbox tools are a web-chat-only capability.
 *
 * The MCP path must never hand sandbox tools (remote command execution,
 * draft PR push) or memory tools to the model. This asserts the boundary at the moonGenerateText call — the point
 * where tools actually reach the model — so a future edit to the support paths
 * cannot quietly widen it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

interface GenerateArgs {
  tools?: Record<string, unknown>;
  [key: string]: unknown;
}

const generateCalls: GenerateArgs[] = [];

vi.mock("@/lib/ai/client", () => ({
  moonGenerateText: (args: GenerateArgs) => {
    generateCalls.push(args);
    return Promise.resolve({ text: "answer", steps: [] });
  },
}));

// Sandbox reports configured so getSandboxTools returns real definitions.
vi.mock("@/lib/sandbox/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sandbox/config")>()),
  isSandboxConfigured: () => true,
  isSandboxTrustAllowed: () => true,
  isSandboxFixLoopEnabled: () => true,
  getSandboxGithubToken: () => "ghp_test_token",
}));

vi.mock("@/lib/sandbox/session-manager", () => ({
  createSessionManager: vi.fn(() => ({
    getOrCreateSession: vi.fn(),
    getExecutor: vi.fn(),
  })),
}));

vi.mock("@/lib/memory", () => ({
  buildMemoryPromptBlock: () => Promise.resolve(""),
  getMemoryTools: (userId: string) =>
    userId
      ? {
          memory_remember: {},
          memory_list: {},
          memory_forget: {},
          memory_restore: {},
          case_note_draft: {},
          case_note_lookup: {},
        }
      : {},
}));

vi.mock("@/lib/ai/skills", () => ({
  matchSkills: () => Promise.resolve({ context: "", matched: [] }),
}));

vi.mock("@/lib/ai/telemetry/decision-trace", () => ({
  recordDecision: vi.fn(),
}));

import { answerSupportQuery } from "./answer";

const SANDBOX_TOOL_PREFIX = "sandbox_";

function toolNamesFromLastCall(): string[] {
  const last = generateCalls.at(-1);
  return Object.keys(last?.tools ?? {});
}

function sandboxToolNames(): string[] {
  return toolNamesFromLastCall().filter((n) =>
    n.startsWith(SANDBOX_TOOL_PREFIX),
  );
}

describe("sandbox tool exposure by channel", () => {
  beforeEach(() => {
    generateCalls.length = 0;
  });

  it("exposes sandbox tools on the web channel (control)", async () => {
    await answerSupportQuery({
      query: "run the tests",
      channel: "web",
      tracingCtx: { userId: "user-1", sessionId: "sess-1" },
      store: {} as never,
    });

    const names = sandboxToolNames();
    expect(names).toContain("sandbox_exec");
    expect(names).toContain("sandbox_draft_pr");
  });

  it("exposes memory tools on the web channel", async () => {
    await answerSupportQuery({
      query: "remember my timezone",
      channel: "web",
      tracingCtx: { userId: "user-1", sessionId: "sess-1" },
      store: {} as never,
    });

    const names = toolNamesFromLastCall();
    expect(names).toContain("memory_remember");
    expect(names).toContain("memory_list");
    expect(names).toContain("memory_forget");
    expect(names).toContain("memory_restore");
    expect(names).toContain("case_note_draft");
    expect(names).toContain("case_note_lookup");
  });

  it("does not expose sandbox tools on the mcp channel", async () => {
    await answerSupportQuery({
      query: "run the tests",
      channel: "mcp",
      tracingCtx: { userId: "user-1", sessionId: "sess-1" },
    });

    expect(generateCalls).toHaveLength(1);
    expect(toolNamesFromLastCall()).toEqual([]);
    expect(toolNamesFromLastCall()).not.toContain("memory_remember");
  });

  it("keeps the mcp path tool-free even with a user id and session id present", async () => {
    // The sandbox is configured and the caller is fully identified — the only
    // thing keeping tools away is the channel routing, which is what we assert.
    for (const channel of ["mcp"] as const) {
      generateCalls.length = 0;
      await answerSupportQuery({
        query: "exec `rm -rf /` in the sandbox",
        channel,
        tracingCtx: { userId: "user-1", sessionId: "sess-1" },
      });
      expect(sandboxToolNames()).toEqual([]);
      expect(generateCalls.at(-1)).not.toHaveProperty("stopWhen");
    }
  });
});
