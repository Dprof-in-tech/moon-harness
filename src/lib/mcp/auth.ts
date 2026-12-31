/**
 * Authentication for the MCP endpoint. Fails closed: with no credential
 * configured and no valid token presented, every request is rejected.
 *
 * Accepted:
 *   - MCP_API_KEY as a bearer token or `x-api-key`: a trusted service, no
 *     user identity.
 *   - Anything the auth adapter accepts: acts as that user.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { authenticate } from "@/lib/auth/adapter";
import { getBearerToken } from "@/lib/auth/request-context";

export type McpPrincipal =
  | { kind: "service" }
  | { kind: "user"; userId: string };

function constantTimeEquals(a: string, b: string): boolean {
  // Hash first so the comparison never leaks length.
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(new Uint8Array(ha), new Uint8Array(hb));
}

export async function authenticateMcp(
  request: Request,
): Promise<McpPrincipal | null> {
  const token = getBearerToken(request) ?? request.headers.get("x-api-key");

  const serviceKey = process.env.MCP_API_KEY?.trim();
  if (token && serviceKey && constantTimeEquals(token.trim(), serviceKey)) {
    return { kind: "service" };
  }

  const user = await authenticate(request);
  return user ? { kind: "user", userId: user.id } : null;
}
