import { beforeEach, describe, expect, it, vi } from "vitest";

const handleMoonQuery = vi.fn();
const createSession = vi.fn();
const appendMessage = vi.fn();

vi.mock("@/lib/moon/handle-query", () => ({
  handleMoonQuery: (...args: unknown[]) => handleMoonQuery(...args),
  isSqlMetaFollowUp: (message: string) => /\bwhat\s+sql\b/i.test(message),
  storeAnalyticsTurn: vi.fn(),
}));

vi.mock("@/lib/db/chat", () => ({
  createSession: (...args: unknown[]) => createSession(...args),
  appendMessage: (...args: unknown[]) => appendMessage(...args),
  updateSessionTitle: vi.fn(),
  deriveTitleFromMessage: (q: string) => q.slice(0, 40),
}));

vi.mock("@/lib/telemetry/track-server", () => ({
  track: vi.fn(),
}));

vi.mock("@/lib/ai/telemetry/decision-trace", () => ({
  runWithDecisionTrace: (fn: () => Promise<unknown>) => fn(),
  recordDecision: vi.fn(),
}));

import { ChatStreamWriter } from "./sse";
import { runChatStream } from "./stream-handler";

function collectStream(
  run: (writer: ChatStreamWriter) => Promise<void>,
): Promise<string> {
  let body = "";
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const writer = new ChatStreamWriter(controller);
      void run(writer).finally(() => controller.close());
    },
  });
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  return (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      body += decoder.decode(value);
    }
    return body;
  })();
}

describe("runChatStream sql meta follow-up", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createSession.mockResolvedValue({ id: "sess-1" });
    appendMessage.mockResolvedValue(undefined);
  });

  it("streams support when SQL-meta cache is empty instead of erroring", async () => {
    handleMoonQuery.mockResolvedValue({
      kind: "support",
      result: {
        answer: "No prior SQL in this session.",
        resolved: true,
        escalated: false,
        sources: [{ title: "Runbook", url: "https://example.com" }],
        trackResolved: true,
        model: "support-model",
        toolCallCount: 1,
      },
    });

    const body = await collectStream((writer) =>
      runChatStream(writer, {
        user: { id: "user-1" },
        store: {} as never,
        query: "what sql did you run?",
        history: [],
      }),
    );

    expect(body).not.toContain("event: error");
    expect(body).toContain("No prior SQL in this session.");
    expect(body).toContain('"model":"support-model"');
  });
});
