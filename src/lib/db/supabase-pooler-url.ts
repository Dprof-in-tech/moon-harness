/**
 * Normalize Supabase Supavisor pooler URLs so tenant routing is reliable.
 *
 * Supavisor requires a tenant identifier via username suffix (role.project_ref),
 * SNI hostname, or `options=reference=<project_ref>`. node-pg/libpq can drop the
 * username suffix on some pooler paths, we always add `options` as a backup.
 *
 * Direct `db.<ref>.supabase.co` often resolves to IPv6 first; many hosts (e.g.
 * DigitalOcean App Platform) cannot route IPv6 to Supabase → EHOSTUNREACH. Prefer
 * IPv4 DNS order and/or rewrite to the session pooler when configured.
 */

import dns from "node:dns";

const PROJECT_REF_PATTERN = /^[a-z0-9]{15,30}$/;

let dnsOrderConfigured = false;

/** Prefer IPv4 when both A and AAAA exist (avoids EHOSTUNREACH on IPv6-only attempts). */
export function preferIpv4Dns(): void {
  if (dnsOrderConfigured) return;
  dnsOrderConfigured = true;
  if (typeof dns.setDefaultResultOrder === "function") {
    dns.setDefaultResultOrder("ipv4first");
  }
}

const DB_HOST_PATTERN = /^db\.([a-z0-9]+)\.supabase\.co$/i;

function extractProjectRefFromUsername(username: string): string | null {
  const decoded = decodeURIComponent(username);
  if (!decoded.includes(".")) return null;
  const ref = decoded.split(".").pop()?.trim();
  if (!ref || !PROJECT_REF_PATTERN.test(ref)) return null;
  return ref;
}

/**
 * Returns a connection string with Supavisor tenant routing params applied.
 */
export function normalizeSupabasePoolerUrl(connectionString: string): string {
  const trimmed = connectionString.trim();
  if (!trimmed) return connectionString;

  try {
    const url = new URL(trimmed);
    if (!url.hostname.includes("pooler.supabase.com")) {
      return trimmed;
    }

    url.searchParams.delete("sslmode");

    const usernameRef = extractProjectRefFromUsername(url.username);
    const explicitRef = process.env.SUPABASE_POOLER_PROJECT_REF?.trim();
    const projectRef =
      usernameRef ??
      (explicitRef && PROJECT_REF_PATTERN.test(explicitRef)
        ? explicitRef
        : null);

    // When username is already role.project_ref, Supavisor routes via the suffix.
    // Adding options=reference= as well breaks auth for custom roles (EAUTHQUERY).
    const options = url.searchParams.get("options") ?? "";
    if (projectRef && !usernameRef && !options.includes("reference=")) {
      url.searchParams.set("options", `reference=${projectRef}`);
    }

    // Transaction pooler (6543) rejects some custom roles (EAUTHQUERY). Session pooler
    // on 5432 works for analytics-style workloads and schema introspection.
    if (url.port === "6543") {
      url.port = "5432";
      url.searchParams.delete("pgbouncer");
    }

    return url.toString();
  } catch {
    return trimmed;
  }
}

function ensurePoolerUsername(username: string, projectRef: string): string {
  const decoded = decodeURIComponent(username);
  if (decoded.includes(".")) return decoded;
  return `${decoded}.${projectRef}`;
}

/**
 * Resolve a Supabase-hosted database URL for the current runtime. Use as
 * `connection.resolveUrl` on a SQL source that points at Supabase Postgres.
 * - Pooler URLs: tenant routing params
 * - Direct db.*.supabase.co: optional rewrite to session pooler (IPv4-friendly)
 */
export function resolveSupabaseDatabaseUrl(connectionString: string): string {
  preferIpv4Dns();

  let resolved = normalizeSupabasePoolerUrl(connectionString);

  try {
    const url = new URL(resolved);
    const dbMatch = url.hostname.match(DB_HOST_PATTERN);
    const poolerHost = process.env.SUPABASE_POOLER_HOST?.trim();

    if (!dbMatch || !poolerHost) {
      return resolved;
    }

    const projectRef =
      process.env.SUPABASE_POOLER_PROJECT_REF?.trim() || dbMatch[1];

    url.hostname = poolerHost;
    url.port = url.port || "5432";
    url.username = ensurePoolerUsername(url.username, projectRef);
    url.searchParams.delete("sslmode");
    // Username suffix handles tenant routing; options=reference breaks custom roles.
    url.searchParams.delete("options");

    resolved = url.toString();
  } catch {
    // keep normalized direct URL + ipv4first
  }

  return resolved;
}
