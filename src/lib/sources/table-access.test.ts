import { describe, expect, it } from "vitest";
import {
  createTableAccess,
  extractReferencedTables,
} from "@/lib/sources/table-access";

const access = createTableAccess({
  allow: ["orders", "customers", "order_items"],
  deny: ["legacy_orders"],
  denyColumns: { customers: ["ssn"], "*": ["password_hash"] },
});

describe("table access policy", () => {
  it("extracts tables from FROM and JOIN", () => {
    expect(
      extractReferencedTables(
        "SELECT * FROM orders o JOIN customers c ON true",
      ),
    ).toEqual(["orders", "customers"]);
  });

  it("is a no-op without a policy", () => {
    const open = createTableAccess();
    expect(open.validateSql("SELECT * FROM anything")).toEqual({ valid: true });
  });

  it("filters the schema to allowed tables and strips denied columns", () => {
    const filtered = access.filterSchema([
      {
        schema: "public",
        table: "customers",
        columns: [
          { name: "name", type: "text", nullable: false },
          { name: "ssn", type: "text", nullable: true },
          { name: "password_hash", type: "text", nullable: true },
        ],
      },
      {
        schema: "public",
        table: "legacy_orders",
        columns: [{ name: "id", type: "bigint", nullable: false }],
      },
      {
        schema: "public",
        table: "audit_log",
        columns: [{ name: "id", type: "bigint", nullable: false }],
      },
    ]);
    expect(filtered.map((t) => t.table)).toEqual(["customers"]);
    expect(filtered[0]?.columns.map((c) => c.name)).toEqual(["name"]);
  });

  it("allows SQL on allowed tables", () => {
    expect(
      access.validateSql(
        "SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id LIMIT 10",
      ),
    ).toEqual({ valid: true });
  });

  it("rejects denied tables", () => {
    const result = access.validateSql("SELECT id FROM legacy_orders LIMIT 5");
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toContain("legacy_orders");
  });

  it("rejects tables outside the allow list", () => {
    const result = access.validateSql("SELECT id FROM audit_log LIMIT 5");
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toContain("allowed table list");
  });

  it("rejects denied columns, per table and global", () => {
    expect(access.validateSql("SELECT c.ssn FROM customers c").valid).toBe(
      false,
    );
    expect(
      access.validateSql("SELECT password_hash FROM customers").valid,
    ).toBe(false);
  });

  it("does not treat CTE names as tables", () => {
    expect(
      access.validateSql(
        "WITH recent AS (SELECT id FROM orders LIMIT 10) SELECT id FROM recent",
      ),
    ).toEqual({ valid: true });
  });

  it("still enforces the policy when the parser cannot read the query", () => {
    const sql =
      "WITH picked AS (SELECT id FROM orders WHERE id = ANY($1::uuid[])) SELECT * FROM picked JOIN audit_log a ON true";
    expect(access.validateSql(sql).valid).toBe(false);
  });

  it("is not fooled by WITH inside a string literal", () => {
    const sql =
      "SELECT 'WITH audit_log AS (' AS note, id FROM audit_log WHERE id = ANY($1::uuid[])";
    expect(access.validateSql(sql).valid).toBe(false);
  });
});
