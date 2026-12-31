import type { SqlSourceDefinition } from "@/lib/domain-pack/types";

/**
 * Example SQL source: your main application database, read-only.
 *
 * Env: DATABASE_URL, plus optional ALLOWED_SCHEMAS (default "public"),
 * MAX_ROWS (default 10000) and QUERY_TIMEOUT_MS (default 30000).
 */
export const primaryDatabase: SqlSourceDefinition = {
  kind: "sql",
  id: "primary",
  label: "the primary application database",
  routeDescription:
    "runs read-only SQL against the primary application database. Answers questions whose answer is rows or aggregates about application records.",
  connection: { urlEnv: "DATABASE_URL" },

  // Describe what the tables mean. The live schema (tables, columns, types) is
  // introspected automatically; this is for everything the schema cannot say:
  // what an entity is, how tables relate, units, status meanings, gotchas.
  businessContext: "",

  // Hard rules the SQL generator must follow for this database, e.g.
  // "amount is stored in minor units", "always filter deleted_at IS NULL".
  sqlRules: "",

  // Rules for presenting results, e.g. currency labelling.
  analyzerRules: "",

  // Restrict what the model can see and query:
  // tableAccess: { allow: ["orders", "customers"], denyColumns: { "*": ["password_hash"] } },

  // Pin a skill from skills/ and knowledge pages to every query:
  // platformSkill: "database-query-workflow",
  // knowledgePages: ["order-lifecycle"],
};
