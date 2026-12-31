import { beforeEach, describe, expect, it, vi } from "vitest";

const insertMock = vi.fn();
const getStoreMock = vi.fn();

vi.mock("@/lib/store", () => ({
  getStore: () => getStoreMock(),
}));

import {
  aggregateDecisionRollups,
  buildPersistedDecisionRows,
  fetchStorePages,
  formatDecisionSelfReport,
  persistDecisionTrace,
  previousIsoWeekRange,
  recordDecision,
  runWithDecisionTrace,
  sanitizeDecisionDetails,
} from "./decision-trace";

const SESSION_UUID = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";

describe("sanitizeDecisionDetails", () => {
  it("drops disallowed keys and never persists question-shaped fragments", () => {
    const out = sanitizeDecisionDetails({
      query: "full user question that must never persist",
      route: "postgres",
      preview: "order abc-123 status for user@corp.com",
      reason: "The user asked about order 0xdeadbeef which cannot be answered",
      rowCount: 3,
      fromCannotAnswer: true,
      wikiPages: "long,list,of,pages",
    });

    expect(out.query).toBeUndefined();
    expect(out.preview).toBeUndefined();
    expect(out.wikiPages).toBeUndefined();
    expect(out.reason).toBeUndefined();
    expect(out.route).toBe("postgres");
    expect(out.rowCount).toBe(3);
    expect(out.fromCannotAnswer).toBe(true);
  });

  it("drops raw routing text and exception messages from durable details", () => {
    expect(
      sanitizeDecisionDetails({
        raw: "support:order-lifecycle,local-development",
        error: "connection timeout to upstream LLM gateway",
        source: "postgres",
      }),
    ).toEqual({ source: "postgres" });
  });

  it("keeps bounded enum reason and fallbackClass values only", () => {
    expect(
      sanitizeDecisionDetails({
        reason: "same_sql",
        fallbackClass: "cannot_answer",
      }),
    ).toEqual({ reason: "same_sql", fallbackClass: "cannot_answer" });

    expect(
      sanitizeDecisionDetails({
        reason: "arbitrary free text",
        fallbackClass: "user_question_snippet",
      }),
    ).toEqual({});
  });
});

describe("buildPersistedDecisionRows", () => {
  it("derives route and fallback_class without prompt fields", () => {
    const rows = buildPersistedDecisionRows(
      [
        {
          step: "route_fallback_support",
          at: "2026-09-01T12:00:00.000Z",
          from: "postgres",
          fallbackClass: "cannot_answer",
          query: "should be stripped by sanitize",
          preview: "should never persist",
        },
      ],
      { userId: "user-1", sessionId: SESSION_UUID },
      "trace-1",
      42,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      trace_id: "trace-1",
      step: "route_fallback_support",
      route: "postgres",
      fallback_class: "cannot_answer",
      user_id: "user-1",
      session_id: SESSION_UUID,
      latency_ms: 42,
    });
    expect(rows[0].details).not.toHaveProperty("query");
    expect(rows[0].details).not.toHaveProperty("preview");
    expect(rows[0].details.fallbackClass).toBe("cannot_answer");
  });

  it("nulls non-UUID session ids before persist", () => {
    const rows = buildPersistedDecisionRows(
      [
        {
          step: "handle_moon_query",
          at: "2026-09-01T12:00:00.000Z",
          route: "support",
        },
      ],
      { userId: "user-1", sessionId: "rag-session-not-a-chat-uuid" },
      "trace-1",
    );

    expect(rows[0].session_id).toBeNull();
  });
});

describe("persistDecisionTrace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertMock.mockResolvedValue({ error: null });
    getStoreMock.mockReturnValue({
      from: () => ({ insert: insertMock }),
    });
  });

  it("caps persisted steps to MAX_DECISION_TRACE_STEPS", async () => {
    const steps = Array.from({ length: 40 }, (_, i) => ({
      step: `step_${i}`,
      at: "2026-09-01T12:00:00.000Z",
    }));

    await persistDecisionTrace(steps, { userId: "u1" });

    const payload = insertMock.mock.calls[0][0];
    expect(payload).toHaveLength(32);
    expect(payload[0].step).toBe("step_8");
    expect(payload[31].step).toBe("step_39");
  });

  it("inserts sanitized rows", async () => {
    await persistDecisionTrace(
      [
        {
          step: "handle_moon_query",
          at: "2026-09-01T12:00:00.000Z",
          route: "support",
        },
      ],
      { userId: "u1" },
      10,
    );

    expect(insertMock).toHaveBeenCalledOnce();
    const payload = insertMock.mock.calls[0][0];
    expect(payload[0].step).toBe("handle_moon_query");
    expect(payload[0].details.route).toBe("support");
  });
});

describe("runWithDecisionTrace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertMock.mockResolvedValue({ error: null });
    getStoreMock.mockReturnValue({
      from: () => ({ insert: insertMock }),
    });
  });

  it("flushes persisted rows when the trace completes", async () => {
    await runWithDecisionTrace(
      async () => {
        recordDecision("route_question", { source: "postgres", raw: "llm" });
      },
      { userId: "u1" },
    );

    await vi.waitFor(() => expect(insertMock).toHaveBeenCalled());
  });
});

describe("aggregateDecisionRollups", () => {
  it("groups by step, route, and fallback class", () => {
    const rollups = aggregateDecisionRollups([
      {
        step: "route_fallback_support",
        route: "postgres",
        fallback_class: "from_postgres",
      },
      {
        step: "route_fallback_support",
        route: "postgres",
        fallback_class: "from_postgres",
      },
      {
        step: "sql_zero_row_recovery_start",
        route: null,
        fallback_class: null,
      },
    ]);

    expect(rollups).toEqual([
      {
        week_start: "",
        step: "route_fallback_support",
        route: "postgres",
        fallback_class: "from_postgres",
        count: 2,
      },
      {
        week_start: "",
        step: "sql_zero_row_recovery_start",
        route: "",
        fallback_class: "",
        count: 1,
      },
    ]);
  });
});

describe("fetchStorePages", () => {
  it("fetches until a short page", async () => {
    const pages = [
      Array.from({ length: 1000 }, (_, i) => ({ id: i })),
      [{ id: 1000 }],
    ];
    let call = 0;
    const rows = await fetchStorePages<{ id: number }>(async (from, to) => {
      const page = pages[call] ?? [];
      call += 1;
      expect(from).toBe(call === 1 ? 0 : 1000);
      expect(to).toBe(call === 1 ? 999 : 1999);
      return { data: page, error: null };
    });
    expect(rows).toHaveLength(1001);
    expect(call).toBe(2);
  });
});

describe("previousIsoWeekRange", () => {
  it("anchors the ISO week window on triggeredAt", () => {
    const { weekStart, weekEnd } = previousIsoWeekRange(
      new Date("2026-09-08T10:00:00.000Z"),
    );
    expect(weekStart).toBe("2026-08-31");
    expect(weekEnd).toBe("2026-09-07");
  });
});

describe("formatDecisionSelfReport", () => {
  it("summarizes fallbacks, SQL regen, and tool failures", () => {
    const text = formatDecisionSelfReport({
      weekStart: "2026-09-01",
      weekEnd: "2026-09-08",
      rollups: [
        {
          week_start: "2026-09-01",
          step: "route_fallback_support",
          route: "postgres",
          fallback_class: "from_postgres",
          count: 4,
        },
        {
          week_start: "2026-09-01",
          step: "sql_zero_row_recovery_start",
          route: "",
          fallback_class: "",
          count: 10,
        },
        {
          week_start: "2026-09-01",
          step: "sql_zero_row_recovery_success",
          route: "",
          fallback_class: "",
          count: 6,
        },
        {
          week_start: "2026-09-01",
          step: "route_question_unrecognized",
          route: "",
          fallback_class: "",
          count: 2,
        },
      ],
      toolFailures: [{ provider: "github", tool: "search_code", count: 3 }],
    });

    expect(text).toContain("Postgres → support fallbacks:* 4");
    expect(text).toContain("SQL regeneration:* 10 starts, 6 success");
    expect(text).toContain("Clarification loops:* 2");
    expect(text).toContain("github/search_code: 3");
    expect(text).toContain("Judgment about Moon");
  });
});
