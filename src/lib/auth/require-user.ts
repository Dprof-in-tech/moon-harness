/**
 * Route guards. Must run inside `runWithRequest` (the HTTP layer does this).
 *
 *   const auth = await requireUser();
 *   if (!auth.ok) return auth.response;
 *   const { user, store } = auth;   // store is limited to this user's rows
 */

import { isAdminEmail } from "@/lib/auth/admin";
import { authenticate, type AuthUser } from "@/lib/auth/adapter";
import { getCurrentRequest } from "@/lib/auth/request-context";
import { getStore, isStoreConfigured, type StoreClient } from "@/lib/store";

export type RequireUserResult =
  | { ok: true; user: AuthUser; store: StoreClient }
  | { ok: false; response: Response };

function fail(status: number, error: string): RequireUserResult {
  return { ok: false, response: Response.json({ error }, { status }) };
}

async function currentUser(): Promise<AuthUser | null> {
  const request = getCurrentRequest();
  return request ? authenticate(request) : null;
}

/** An authenticated user plus their own slice of the store. */
export async function requireUser(): Promise<RequireUserResult> {
  const user = await currentUser();
  if (!user) return fail(401, "Unauthorized");
  if (!isStoreConfigured()) {
    return fail(503, "This feature needs a store. None is configured.");
  }
  return { ok: true, user, store: getStore().forUser(user.id) };
}

export type RequireAdminResult =
  | { ok: true; user: AuthUser }
  | { ok: false; response: Response };

/** Admin guard for ops surfaces (jobs, queues, status): ADMIN_EMAILS. */
export async function requireAdmin(): Promise<RequireAdminResult> {
  const user = await currentUser();
  if (!user) return fail(401, "Unauthorized") as RequireAdminResult;
  if (!isAdminEmail(user.email)) {
    return fail(403, "Forbidden") as RequireAdminResult;
  }
  return { ok: true, user };
}
