import { describe, expect, it, vi } from "vitest";
import { StoreClient, type SqlExecutor } from "@/lib/store/query";

function capture(rows: Record<string, unknown>[] = []) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const exec: SqlExecutor = vi.fn(async (sql, params) => {
    calls.push({ sql, params });
    return { rows };
  });
  return { exec, calls, store: new StoreClient(exec) };
}

describe("store query: system store", () => {
  it("compiles a filtered, ordered, limited select with bound values", async () => {
    const { store, calls } = capture([{ id: "1" }]);
    const { data, error } = await store
      .from("chat_sessions")
      .select("id, title")
      .eq("user_id", "u1")
      .is("title", null)
      .order("updated_at", { ascending: false })
      .limit(5);
    expect(error).toBeNull();
    expect(data).toEqual([{ id: "1" }]);
    expect(calls[0].sql).toBe(
      'SELECT "id", "title" FROM "chat_sessions" WHERE "user_id" = $1 AND "title" IS NULL ORDER BY "updated_at" DESC LIMIT $2',
    );
    expect(calls[0].params).toEqual(["u1", 5]);
  });

  it("never interpolates a value into SQL", async () => {
    const { store, calls } = capture();
    await store
      .from("skills")
      .select("id")
      .eq("name", "x'; DROP TABLE skills;--");
    expect(calls[0].sql).not.toContain("DROP");
    expect(calls[0].params).toEqual(["x'; DROP TABLE skills;--"]);
  });

  it("rejects unknown tables and unsafe identifiers", async () => {
    const { store } = capture();
    expect(() => store.from("pg_shadow")).toThrow(/Unknown store table/);
    const bad = await store.from("skills").select("id; DROP TABLE skills");
    expect(bad.error?.message).toMatch(/Invalid identifier/);
    expect(() =>
      store.from("skills").select("id").eq('a" OR 1=1 --', 1),
    ).toThrow(/Invalid identifier/);
  });

  it("encodes JSON columns and returns inserted rows on request", async () => {
    const { store, calls } = capture([{ id: "m1" }]);
    const { data } = await store
      .from("chat_messages")
      .insert({
        session_id: "s1",
        role: "user",
        content: "hi",
        sources: [{ title: "t", url: "u" }],
      })
      .select()
      .single();
    expect(data).toEqual({ id: "m1" });
    expect(calls[0].sql).toBe(
      'INSERT INTO "chat_messages" ("session_id", "role", "content", "sources") VALUES ($1, $2, $3, $4::jsonb) RETURNING *',
    );
    expect(calls[0].params[3]).toBe('[{"title":"t","url":"u"}]');
  });

  it("drops undefined values and upserts on the conflict target", async () => {
    const { store, calls } = capture();
    await store.from("moon_durable_facts").upsert(
      {
        user_id: "u1",
        content: "c1",
        category: "t",
        source_ref: undefined,
      },
      { onConflict: "user_id,content" },
    );
    expect(calls[0].sql).toBe(
      'INSERT INTO "moon_durable_facts" ("user_id", "content", "category") VALUES ($1, $2, $3) ON CONFLICT ("user_id", "content") DO UPDATE SET "category" = EXCLUDED."category"',
    );
  });

  it("counts without fetching rows", async () => {
    const { store, calls } = capture([{ count: 7 }]);
    const { count, data } = await store
      .from("moon_durable_facts")
      .select("id", { count: "exact", head: true })
      .eq("user_id", "u1");
    expect(count).toBe(7);
    expect(data).toBeNull();
    expect(calls[0].sql).toBe(
      'SELECT count(*)::int AS count FROM "moon_durable_facts" WHERE "user_id" = $1',
    );
  });

  it("single() and maybeSingle() report row-count mismatches as errors", async () => {
    const none = capture([]);
    expect(
      (await none.store.from("skills").select().eq("id", "x").single()).error
        ?.code,
    ).toBe("NO_ROWS");
    expect(
      (await none.store.from("skills").select().eq("id", "x").maybeSingle())
        .data,
    ).toBeNull();
    const two = capture([{ id: 1 }, { id: 2 }]);
    expect(
      (await two.store.from("skills").select().maybeSingle()).error?.code,
    ).toBe("MULTIPLE_ROWS");
  });

  it("returns executor failures as an error, never a throw", async () => {
    const store = new StoreClient(async () => {
      throw Object.assign(new Error("duplicate key"), { code: "23505" });
    });
    const result = await store
      .from("skills")
      .insert({ user_id: "u", name: "n" });
    expect(result).toEqual({
      data: null,
      error: { message: "duplicate key", code: "23505" },
      count: null,
    });
  });

  it("normalizes timestamps and dates to strings", async () => {
    const { store } = capture([
      {
        week_start: new Date(2026, 0, 5),
        created_at: new Date("2026-01-05T10:00:00Z"),
      },
    ]);
    const { data } = await store.from("moon_decision_rollup_weekly").select();
    expect(data[0]).toEqual({
      week_start: "2026-01-05",
      created_at: "2026-01-05T10:00:00.000Z",
    });
  });

  it("runs named procedures and rejects unknown ones", async () => {
    const { store, calls } = capture([{ consecutive_misses: 3 }]);
    expect(
      (await store.rpc("moon_case_note_bump_misses", { p_note_id: "n1" })).data,
    ).toBe(3);
    expect(calls[0].params).toEqual(["n1"]);
    expect((await store.rpc("drop_everything")).error?.message).toMatch(
      /Unknown store procedure/,
    );
  });
});

describe("store query: user-scoped store", () => {
  it("adds the owner filter to reads, updates and deletes", async () => {
    const { store, calls } = capture();
    const mine = store.forUser("u1");
    await mine.from("moon_durable_facts").select("*");
    await mine.from("chat_sessions").update({ title: "t" }).eq("id", "s1");
    await mine.from("moon_durable_facts").delete().eq("id", "f1");
    expect(calls[0].sql).toBe(
      'SELECT * FROM "moon_durable_facts" WHERE "user_id" = $1',
    );
    expect(calls[1].sql).toBe(
      'UPDATE "chat_sessions" SET "title" = $1 WHERE "id" = $2 AND "user_id" = $3',
    );
    expect(calls[1].params).toEqual(["t", "s1", "u1"]);
    expect(calls[2].sql).toBe(
      'DELETE FROM "moon_durable_facts" WHERE "id" = $1 AND "user_id" = $2',
    );
  });

  it("lets a user read shared skills but only change their own", async () => {
    const { store, calls } = capture();
    const mine = store.forUser("u1");
    await mine.from("skills").select("id");
    await mine.from("skills").delete().eq("id", "k1");
    expect(calls[0].sql).toBe(
      'SELECT "id" FROM "skills" WHERE ("user_id" = $1 OR "is_shared" IS TRUE)',
    );
    expect(calls[1].sql).toBe(
      'DELETE FROM "skills" WHERE "id" = $1 AND "user_id" = $2',
    );
  });

  it("scopes child rows through the parent the user owns", async () => {
    const { store, calls } = capture();
    await store
      .forUser("u1")
      .from("chat_messages")
      .select()
      .eq("session_id", "s1");
    expect(calls[0].sql).toBe(
      'SELECT * FROM "chat_messages" WHERE "session_id" = $1 AND "session_id" IN (SELECT "id" FROM "chat_sessions" WHERE "user_id" = $2)',
    );
  });

  it("refuses to insert a child row under someone else's parent", async () => {
    const calls: string[] = [];
    const store = new StoreClient(async (sql) => {
      calls.push(sql);
      return { rows: [] }; // ownership lookup finds nothing
    });
    const result = await store
      .forUser("u1")
      .from("chat_messages")
      .insert({ session_id: "not-mine", role: "user", content: "x" });
    expect(result.error?.message).toMatch(/another user's chat_sessions/);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('FROM "chat_sessions"');
  });

  it("refuses to write rows for another user", async () => {
    const { store, exec } = capture();
    const mine = store.forUser("u1");
    const insert = await mine
      .from("chat_sessions")
      .insert({ user_id: "u2", title: "x" });
    const reassign = await mine
      .from("chat_sessions")
      .update({ user_id: "u2" })
      .eq("id", "s1");
    expect(insert.error?.message).toMatch(/another user/);
    expect(reassign.error?.message).toMatch(/another user/);
    expect(exec).not.toHaveBeenCalled();
  });

  it("cannot take over another user's row through an upsert", async () => {
    const { store, calls } = capture();
    await store
      .forUser("u1")
      .from("skill_activations")
      .upsert(
        { user_id: "u1", skill_id: "k1", created_at: "now" },
        { onConflict: "user_id,skill_id" },
      );
    expect(calls[0].sql).toContain('WHERE "skill_activations"."user_id" = $4');
  });

  it("has no access to system tables or procedures", async () => {
    const { store, exec } = capture();
    const mine = store.forUser("u1");
    expect(
      (await mine.from("moon_case_notes").select()).error?.message,
    ).toMatch(/not available/);
    expect(
      (await mine.from("events").insert({ event: "x" })).error?.message,
    ).toMatch(/not available/);
    expect(
      (await mine.rpc("moon_case_note_bump_misses", { p_note_id: "n" })).error
        ?.message,
    ).toMatch(/not available/);
    expect(exec).not.toHaveBeenCalled();
  });
});
