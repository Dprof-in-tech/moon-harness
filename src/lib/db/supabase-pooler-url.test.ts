import { describe, it, expect, afterEach } from "vitest";
import {
  normalizeSupabasePoolerUrl,
  resolveSupabaseDatabaseUrl,
} from "./supabase-pooler-url";

describe("normalizeSupabasePoolerUrl", () => {
  afterEach(() => {
    delete process.env.SUPABASE_POOLER_PROJECT_REF;
    delete process.env.SUPABASE_POOLER_HOST;
  });

  it("adds reference options for Supavisor pooler URLs", () => {
    const input =
      "postgresql://moon.abcdefghijklmnopqrst:secret@aws-0-eu-central-1.pooler.supabase.com:6543/postgres";
    const out = normalizeSupabasePoolerUrl(input);
    const url = new URL(out);

    // role.project_ref username is enough, do not add options=reference (breaks pooler auth)
    expect(url.searchParams.has("options")).toBe(false);
    expect(url.port).toBe("5432");
    expect(url.searchParams.has("pgbouncer")).toBe(false);
  });

  it("leaves direct Supabase host URLs unchanged", () => {
    const input =
      "postgresql://postgres:secret@db.abcdefghijklmnopqrst.supabase.co:5432/postgres";
    expect(normalizeSupabasePoolerUrl(input)).toBe(input);
  });

  it("rewrites direct db host to pooler when SUPABASE_POOLER_HOST is set", () => {
    process.env.SUPABASE_POOLER_HOST = "aws-0-eu-central-1.pooler.supabase.com";
    const input =
      "postgresql://moon:secret@db.abcdefghijklmnopqrst.supabase.co:5432/postgres";
    const out = resolveSupabaseDatabaseUrl(input);
    const url = new URL(out);
    expect(url.hostname).toBe("aws-0-eu-central-1.pooler.supabase.com");
    expect(url.username).toBe("moon.abcdefghijklmnopqrst");
    expect(url.searchParams.has("options")).toBe(false);
  });

  it("does not add options when username already has project ref", () => {
    const input =
      "postgresql://moon.abcdefghijklmnopqrst:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres";
    const out = resolveSupabaseDatabaseUrl(input);
    const url = new URL(out);
    expect(url.searchParams.has("options")).toBe(false);
  });

  it("prefers SUPABASE_POOLER_PROJECT_REF when set", () => {
    process.env.SUPABASE_POOLER_PROJECT_REF = "customprojectref12345";
    const input =
      "postgresql://postgres:secret@aws-0-eu-central-1.pooler.supabase.com:6543/postgres";
    const out = normalizeSupabasePoolerUrl(input);
    expect(new URL(out).searchParams.get("options")).toBe(
      "reference=customprojectref12345",
    );
  });
});
