import { describe, expect, it, vi } from "vitest";
import { createSession, listSessions } from "./chat";

describe("chat sessions", () => {
  it("lists sessions newest first with a limit", async () => {
    const limit = vi.fn().mockResolvedValue({
      data: [{ id: "s-1", title: "Hello" }],
      error: null,
    });
    const order = vi.fn().mockReturnValue({ limit });
    const from = vi.fn().mockReturnValue({ select: () => ({ order }) });

    const sessions = await listSessions({ from } as never, 5);

    expect(from).toHaveBeenCalledWith("chat_sessions");
    expect(order).toHaveBeenCalledWith("updated_at", { ascending: false });
    expect(limit).toHaveBeenCalledWith(5);
    expect(sessions).toHaveLength(1);
  });

  it("creates a session for the user and throws on a store error", async () => {
    const insert = vi.fn().mockReturnValue({
      select: () => ({
        single: () => Promise.resolve({ data: { id: "s-2" }, error: null }),
      }),
    });
    const store = { from: () => ({ insert }) } as never;
    expect(await createSession(store, "u-1", "Title")).toEqual({ id: "s-2" });
    expect(insert).toHaveBeenCalledWith({ user_id: "u-1", title: "Title" });

    const failing = {
      from: () => ({
        insert: () => ({
          select: () => ({
            single: () =>
              Promise.resolve({ data: null, error: { message: "boom" } }),
          }),
        }),
      }),
    } as never;
    await expect(createSession(failing, "u-1", "T")).rejects.toThrow("boom");
  });
});
