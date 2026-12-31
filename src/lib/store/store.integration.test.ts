/**
 * Runs the store layer and the modules built on it against a real Postgres.
 * Opt-in: set STORE_TEST_DATABASE_URL to an empty, disposable database.
 *
 *   docker run -d --rm --name store-test -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16-alpine
 *   STORE_TEST_DATABASE_URL=postgresql://postgres:test@localhost:54329/postgres pnpm test store.integration
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/jobs/redis", () => ({
  redis: { get: vi.fn(), set: vi.fn(), del: vi.fn(), scan: vi.fn() },
}));

import {
  appendMessage,
  createSession,
  deleteSession,
  getMessages,
  getSession,
  listSessions,
  updateSessionTitle,
} from "@/lib/db/chat";
import {
  activateSkill,
  createSkill,
  deleteSkill,
  listActiveSkillIds,
  listOwnSkills,
  listSharedSkills,
} from "@/lib/db/skills";
import { StoreClient } from "@/lib/store/query";

const url = process.env.STORE_TEST_DATABASE_URL;

describe.skipIf(!url)("store against Postgres", () => {
  let pool: pg.Pool;
  let system: StoreClient;
  let alice: StoreClient;
  let bob: StoreClient;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    const schema = readFileSync(
      join(process.cwd(), "store/schema.sql"),
      "utf8",
    );
    await pool.query(schema);
    await pool.query(schema); // must be safe to re-run
    await pool.query(
      "TRUNCATE chat_sessions, skills, events, moon_durable_facts, moon_incident_bundles, moon_decision_records, moon_decision_rollup_weekly CASCADE",
    );
    system = new StoreClient(async (sql, params) => ({
      rows: (await pool.query(sql, params)).rows,
    }));
    alice = system.forUser("alice");
    bob = system.forUser("bob");
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("chat: a user sees and changes only their own sessions and messages", async () => {
    const a = await createSession(alice, "alice", "Alice chat");
    const b = await createSession(bob, "bob", "Bob chat");
    expect(typeof a.created_at).toBe("string");

    await appendMessage(alice, a.id, "user", "hello", [
      { title: "t", url: "u" },
    ]);
    await appendMessage(alice, a.id, "assistant", "hi");

    expect((await listSessions(alice)).map((s) => s.id)).toEqual([a.id]);
    expect(await getSession(alice, b.id)).toBeNull();
    expect(await getMessages(bob, a.id)).toEqual([]);

    const mine = await getMessages(alice, a.id);
    expect(mine.map((m) => m.content)).toEqual(["hello", "hi"]);
    expect(mine[0].sources).toEqual([{ title: "t", url: "u" }]);
    expect((await getMessages(alice, a.id, { limit: 1 }))[0].content).toBe(
      "hi",
    );

    // Bob cannot write into, rename or delete Alice's session.
    await expect(appendMessage(bob, a.id, "user", "intruder")).rejects.toThrow(
      /another user/,
    );
    await updateSessionTitle(bob, a.id, "hijacked");
    await deleteSession(bob, a.id);
    expect((await getSession(alice, a.id))?.title).toBe("Alice chat");
    expect(await getMessages(alice, a.id)).toHaveLength(2);

    await expect(createSession(bob, "alice", "forged")).rejects.toThrow(
      /another user/,
    );

    await deleteSession(alice, a.id);
    expect(await getSession(alice, a.id)).toBeNull();
    const left = await pool.query(
      "SELECT count(*)::int AS n FROM chat_messages WHERE session_id = $1",
      [a.id],
    );
    expect(left.rows[0].n).toBe(0);
  });

  it("skills: shared skills are readable by others, writable only by the owner", async () => {
    const mine = await createSkill(alice, "alice", "Alice", {
      name: "private",
      description: "d",
      body: "b",
      is_shared: false,
    } as never);
    const shared = await createSkill(alice, "alice", "Alice", {
      name: "shared",
      description: "d",
      body: "b",
      is_shared: true,
    } as never);

    expect((await listOwnSkills(bob)).map((s) => s.id)).not.toContain(mine.id);
    expect((await listSharedSkills(bob)).map((s) => s.id)).toEqual([shared.id]);

    await activateSkill(bob, "bob", shared.id);
    await activateSkill(bob, "bob", shared.id); // idempotent
    expect(await listActiveSkillIds(bob, "bob")).toEqual([shared.id]);
    expect(await listActiveSkillIds(alice, "alice")).toEqual([]);

    await deleteSkill(bob, shared.id);
    expect((await listSharedSkills(alice)).map((s) => s.id)).toEqual([
      shared.id,
    ]);
    await deleteSkill(alice, shared.id);
    expect(await listSharedSkills(alice)).toEqual([]);
  });

  it("system store: json and array containment, in, range, count, dates, procedures", async () => {
    const session = "11111111-1111-4111-8111-111111111111";
    const { error: bundleError } = await system
      .from("moon_incident_bundles")
      .insert({
        entity_id: "order-1",
        user_id: "alice",
        chat_session_ids: [session],
        metadata: { sandbox_fix_pr_url: "https://example.test/pr/1", n: 1 },
      });
    expect(bundleError).toBeNull();

    const byArray = await system
      .from("moon_incident_bundles")
      .select("entity_id")
      .contains("chat_session_ids", [session]);
    const byJson = await system
      .from("moon_incident_bundles")
      .select("entity_id, metadata")
      .contains("metadata", {
        sandbox_fix_pr_url: "https://example.test/pr/1",
      });
    const miss = await system
      .from("moon_incident_bundles")
      .select("entity_id")
      .contains("metadata", { sandbox_fix_pr_url: "nope" });
    expect(byArray.data).toEqual([{ entity_id: "order-1" }]);
    expect(byJson.data[0].metadata.n).toBe(1);
    expect(miss.data).toEqual([]);

    await system.from("moon_durable_facts").insert([
      { user_id: "alice", content: "one" },
      { user_id: "alice", content: "two" },
      {
        user_id: "alice",
        content: "three",
        forgotten_at: new Date().toISOString(),
      },
    ]);
    const { count } = await system
      .from("moon_durable_facts")
      .select("id", { count: "exact", head: true })
      .eq("user_id", "alice")
      .is("forgotten_at", null);
    expect(count).toBe(2);
    const forgotten = await system
      .from("moon_durable_facts")
      .select("content")
      .not("forgotten_at", "is", null);
    expect(forgotten.data).toEqual([{ content: "three" }]);
    const picked = await system
      .from("moon_durable_facts")
      .select("content")
      .in("content", ["one", "three"])
      .order("content");
    expect(picked.data.map((r: { content: string }) => r.content)).toEqual([
      "one",
      "three",
    ]);
    const page = await system
      .from("moon_durable_facts")
      .select("content")
      .order("content")
      .range(1, 2);
    expect(page.data.map((r: { content: string }) => r.content)).toEqual([
      "three",
      "two",
    ]);

    const rollup = {
      week_start: "2026-01-05",
      step: "route",
      route: "primary",
      fallback_class: "",
      count: 2,
    };
    await system
      .from("moon_decision_rollup_weekly")
      .upsert(rollup, { onConflict: "week_start,step,route,fallback_class" });
    await system
      .from("moon_decision_rollup_weekly")
      .upsert(
        { ...rollup, count: 5 },
        { onConflict: "week_start,step,route,fallback_class" },
      );
    const rolled = await system
      .from("moon_decision_rollup_weekly")
      .select("week_start, count");
    expect(rolled.data).toEqual([{ week_start: "2026-01-05", count: 5 }]);

    const note = await system
      .from("moon_case_notes")
      .insert({
        signature_key: "incident:checkout:timeout:prod",
        user_id: "alice",
        status: "confirmed",
        attempts: [{ tried: "restart" }],
      })
      .select("id, attempts")
      .single();
    expect(note.data.attempts).toEqual([{ tried: "restart" }]);
    expect(
      (
        await system.rpc("moon_case_note_bump_misses", {
          p_note_id: note.data.id,
        })
      ).data,
    ).toBe(1);
    expect(
      (
        await system.rpc("moon_case_note_bump_misses", {
          p_note_id: note.data.id,
        })
      ).data,
    ).toBe(2);
    expect(
      (
        await system.rpc("moon_case_note_reset_misses", {
          p_note_id: note.data.id,
        })
      ).data,
    ).toBe(true);
    expect(
      (
        await system.rpc("moon_case_note_record_retrieval", {
          p_note_id: "22222222-2222-4222-8222-222222222222",
        })
      ).data,
    ).toBe(false);

    const dup = await system.from("moon_case_notes").insert({
      signature_key: "incident:checkout:timeout:prod",
      user_id: "bob",
      status: "draft",
    });
    expect(dup.error?.code).toBe("23505");
  });
});
