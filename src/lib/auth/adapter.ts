/**
 * Who is calling? The harness does not own user accounts. An auth adapter
 * turns a request into a user, or null when the request is not authenticated.
 *
 *   configureAuth(async (request) => {
 *     const session = await mySessions.verify(request.headers.get("authorization"));
 *     return session ? { id: session.userId, email: session.email } : null;
 *   });
 *
 * Built in: set AUTH_JWT_SECRET to accept HS256 bearer JWTs (`sub` is the
 * user id, `email` and `name` are read when present). With no adapter and no
 * secret, every user route answers 401.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { getBearerToken } from "@/lib/auth/request-context";

export interface AuthUser {
  /** Stable id. Used as the owner of everything the user stores. */
  id: string;
  email?: string | null;
  name?: string | null;
}

export type AuthAdapter = (request: Request) => Promise<AuthUser | null>;

let adapter: AuthAdapter | null = null;

/** Use a custom auth adapter. Call before the first request. */
export function configureAuth(next: AuthAdapter | null): void {
  adapter = next;
}

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(segment, "base64url").toString("utf8"),
    );
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Verify an HS256 JWT. Returns its claims, or null for anything invalid. */
export function verifyHs256Jwt(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;

  const header = decodeSegment(headerB64);
  // Pin the algorithm: never trust the token to pick one.
  if (!header || header.alg !== "HS256") return null;

  const expected = createHmac("sha256", secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();
  const given = Buffer.from(signatureB64, "base64url");
  if (
    given.length !== expected.length ||
    !timingSafeEqual(new Uint8Array(given), new Uint8Array(expected))
  ) {
    return null;
  }

  const claims = decodeSegment(payloadB64);
  if (!claims) return null;
  if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) return null;
  if (typeof claims.nbf === "number" && claims.nbf > nowSeconds) return null;
  return claims;
}

function audienceMatches(claim: unknown, expected: string): boolean {
  return Array.isArray(claim) ? claim.includes(expected) : claim === expected;
}

/** HS256 bearer-JWT adapter. Optional issuer and audience checks. */
export function jwtAuth(options: {
  secret: string;
  issuer?: string;
  audience?: string;
}): AuthAdapter {
  return async (request) => {
    const token = getBearerToken(request);
    if (!token) return null;
    const claims = verifyHs256Jwt(token, options.secret);
    if (!claims) return null;
    if (options.issuer && claims.iss !== options.issuer) return null;
    if (options.audience && !audienceMatches(claims.aud, options.audience)) {
      return null;
    }
    if (typeof claims.sub !== "string" || !claims.sub) return null;
    return {
      id: claims.sub,
      email: typeof claims.email === "string" ? claims.email : null,
      name: typeof claims.name === "string" ? claims.name : null,
    };
  };
}

function envAdapter(): AuthAdapter | null {
  const secret = process.env.AUTH_JWT_SECRET?.trim();
  if (!secret) return null;
  return jwtAuth({
    secret,
    issuer: process.env.AUTH_JWT_ISSUER?.trim() || undefined,
    audience: process.env.AUTH_JWT_AUDIENCE?.trim() || undefined,
  });
}

/** The user behind a request, or null. Never throws. */
export async function authenticate(request: Request): Promise<AuthUser | null> {
  const active = adapter ?? envAdapter();
  if (!active) return null;
  try {
    const user = await active(request);
    return user && typeof user.id === "string" && user.id ? user : null;
  } catch (err) {
    console.warn("[auth] adapter failed:", (err as Error).message);
    return null;
  }
}
