/**
 * Per-request context. The HTTP layer runs each handler inside
 * `runWithRequest`, so auth helpers can read the caller's credentials without
 * every function having to pass the request down.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const storage = new AsyncLocalStorage<{ request: Request }>();

export function runWithRequest<T>(request: Request, fn: () => T): T {
  return storage.run({ request }, fn);
}

export function getCurrentRequest(): Request | null {
  return storage.getStore()?.request ?? null;
}

/** Bearer token of the current request, or null. */
export function getBearerToken(
  request: Request | null = getCurrentRequest(),
): string | null {
  const header = request?.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}
