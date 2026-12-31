import { describe, expect, it } from "vitest";
import { parseRouteModelOutput } from "@/lib/ai/query-router";

const pages = new Set(["order-lifecycle", "refund-policy"]);

describe("parseRouteModelOutput", () => {
  it("parses support with knowledge page keys", () => {
    expect(
      parseRouteModelOutput("support:order-lifecycle,refund-policy", pages),
    ).toEqual({
      source: "support",
      wikiPages: ["order-lifecycle", "refund-policy"],
    });
  });

  it("filters unknown page keys", () => {
    expect(
      parseRouteModelOutput("support:fake-page,order-lifecycle", pages),
    ).toEqual({
      source: "support",
      wikiPages: ["order-lifecycle"],
    });
  });

  it("returns bare support without pages", () => {
    expect(parseRouteModelOutput("support", pages)).toEqual({
      source: "support",
      wikiPages: [],
    });
  });

  it("ignores colon suffix for data sources", () => {
    expect(parseRouteModelOutput("primary:extra", pages)).toEqual({
      source: "primary",
      wikiPages: [],
    });
  });
});
