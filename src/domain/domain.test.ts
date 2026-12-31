import { afterAll, describe, expect, it } from "vitest";
import { configureDomainPack, domainPack } from "@/domain";
import {
  getDefaultSourceId,
  getSqlSource,
  listSources,
} from "@/lib/sources/registry";
import { webSupportPersona } from "@/lib/support/prompts";
import type { DomainPack } from "@/lib/domain-pack/types";

const original: DomainPack = { ...domainPack };

const custom: DomainPack = {
  app: { name: "Orbit", description: "a billing assistant" },
  sources: [
    {
      kind: "sql",
      id: "billing",
      label: "the billing database",
      routeDescription: "runs read-only SQL against billing",
      connection: { urlEnv: "BILLING_DATABASE_URL" },
    },
  ],
  defaultSourceId: "billing",
};

afterAll(() => configureDomainPack(original));

describe("configureDomainPack", () => {
  it("starts on the example pack", () => {
    expect(getDefaultSourceId()).toBe("primary");
    expect(getSqlSource("primary")).toBeDefined();
  });

  it("swaps the pack everything reads: sources, registry and prompts", () => {
    configureDomainPack(custom);
    expect(domainPack.app.name).toBe("Orbit");
    expect(listSources().map((s) => s.id)).toEqual(["billing"]);
    expect(getDefaultSourceId()).toBe("billing");
    expect(getSqlSource("billing")).toBeDefined();
    expect(getSqlSource("primary")).toBeUndefined();
    expect(webSupportPersona(false)).toContain(
      "You are Orbit, a billing assistant.",
    );
  });

  it("rejects an invalid pack and keeps the current one", () => {
    expect(() =>
      configureDomainPack({ ...custom, defaultSourceId: "missing" }),
    ).toThrow(/Invalid domain pack/);
    expect(getDefaultSourceId()).toBe("billing");
  });
});
