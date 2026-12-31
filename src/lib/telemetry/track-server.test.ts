import { beforeEach, describe, expect, it, vi } from "vitest";

const getStoreMock = vi.fn();

vi.mock("@/lib/store", () => ({
  getStore: () => getStoreMock(),
}));

import { track } from "./track-server";

describe("track", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not throw when getStore fails synchronously", () => {
    getStoreMock.mockImplementation(() => {
      throw new TypeError("Invalid URL");
    });

    expect(() =>
      track("user-1", "sandbox_draft_pr_opened", { repo: "acme/harness" }),
    ).not.toThrow();
  });

  it("accepts null userId for system events", () => {
    const insertMock = vi.fn().mockResolvedValue({ error: null });
    getStoreMock.mockReturnValue({
      from: () => ({ insert: insertMock }),
    });

    expect(() => track(null, "system_event", { source: "test" })).not.toThrow();
    expect(insertMock).toHaveBeenCalledWith({
      user_id: null,
      event: "system_event",
      properties: { source: "test" },
      session_id: null,
    });
  });
});
