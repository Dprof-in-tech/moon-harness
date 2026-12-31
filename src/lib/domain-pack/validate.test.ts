import { describe, expect, it } from "vitest";
import type { DomainPack, SourceDefinition } from "@/lib/domain-pack/types";
import {
  defineDomainPack,
  validateDomainPack,
} from "@/lib/domain-pack/validate";

const sql = (id: string): SourceDefinition => ({
  kind: "sql",
  id,
  label: "a database",
  routeDescription: "rows",
  connection: { urlEnv: "DATABASE_URL" },
});

const pack = (over: Partial<DomainPack> = {}): DomainPack => ({
  app: { name: "Assistant", description: "an assistant" },
  sources: [sql("primary")],
  defaultSourceId: "primary",
  ...over,
});

describe("validateDomainPack", () => {
  it("accepts a minimal pack", () => {
    expect(validateDomainPack(pack())).toEqual([]);
    expect(defineDomainPack(pack()).defaultSourceId).toBe("primary");
  });

  it("rejects the reserved support id", () => {
    const problems = validateDomainPack(
      pack({ sources: [sql("support")], defaultSourceId: "support" }),
    );
    expect(problems.join(" ")).toContain("reserved");
  });

  it("rejects duplicate and malformed ids", () => {
    const problems = validateDomainPack(
      pack({ sources: [sql("primary"), sql("primary"), sql("Bad Id")] }),
    );
    expect(problems.join(" ")).toContain("duplicate");
    expect(problems.join(" ")).toContain("must match");
  });

  it("rejects an unknown default source", () => {
    expect(() => defineDomainPack(pack({ defaultSourceId: "nope" }))).toThrow(
      /not a declared source/,
    );
  });
});
