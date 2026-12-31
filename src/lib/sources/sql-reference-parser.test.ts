import { describe, expect, it } from "vitest";
import {
  extractCteNames,
  extractCteNamesRegex,
  parseSqlReferences,
  parseSqlTableRefs,
} from "@/lib/sources/sql-reference-parser";

describe("sql-reference-parser", () => {
  it("parses tables from JOIN query", () => {
    const refs = parseSqlReferences(
      "SELECT po.id FROM orders po JOIN customers pp ON po.customer_id = pp.id LIMIT 10",
    );
    expect(refs?.tables).toContain("orders");
    expect(refs?.tables).toContain("customers");
  });

  it("parses deprecated column reference", () => {
    const refs = parseSqlReferences(
      "SELECT pp.legacy_name FROM customers pp LIMIT 5",
    );
    expect(refs?.columns.some((c) => c.column === "legacy_name")).toBe(true);
  });

  it("returns null on invalid SQL", () => {
    expect(parseSqlReferences("NOT VALID SQL @@")).toBeNull();
  });

  it("excludes CTE names from table list", () => {
    const refs = parseSqlReferences(`
      WITH attempted AS (
        SELECT po.customer_id AS provider_id
        FROM orders po GROUP BY 1
      )
      SELECT pp.id FROM customers pp
      LEFT JOIN attempted a ON a.provider_id = pp.id
    `);
    expect(refs?.tables).toContain("orders");
    expect(refs?.tables).toContain("customers");
    expect(refs?.tables).not.toContain("attempted");
  });

  it("extracts CTE names via regex when ANY($1::uuid[]) breaks astify", () => {
    const sql = `
      WITH orders AS (
        SELECT po.id FROM orders po
        WHERE po.id = ANY($1::uuid[])
      )
      SELECT o.id FROM orders o
      JOIN provider_offers offr ON true
    `;
    expect(parseSqlReferences(sql)).toBeNull();
    expect(parseSqlTableRefs(sql)).toBeNull();
    expect([...extractCteNamesRegex(sql)]).toEqual(["orders"]);
    expect([...extractCteNames(sql)]).toContain("orders");
  });

  it("does not treat WITH inside string literals as a CTE", () => {
    const sql =
      "SELECT * FROM provider_order_tokens WHERE note = 'x WITH provider_order_tokens AS ('";
    expect([...extractCteNamesRegex(sql)]).toEqual([]);
    expect([...extractCteNames(sql)]).toEqual([]);
  });

  it("does not merge regex CTEs when astify succeeds", () => {
    const sql =
      "SELECT * FROM provider_order_tokens WHERE note = 'WITH provider_order_tokens AS ('";
    expect([...extractCteNames(sql)]).toEqual([]);
  });

  it("extracts CTE with column list when ANY($1::uuid[]) breaks astify", () => {
    const sql = `
      WITH a (x) AS (
        SELECT po.id FROM orders po WHERE po.id = ANY($1::uuid[])
      )
      SELECT * FROM a
    `;
    expect([...extractCteNames(sql)]).toEqual(["a"]);
  });
});
