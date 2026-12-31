/**
 * GET /api/health (also /health)
 *
 * Liveness plus the state of the optional store. The store is optional, so
 * "not configured" is healthy; a configured store that cannot be reached is
 * not.
 */

import { getStore, isStoreConfigured } from "@/lib/store";

type HealthStatus = "healthy" | "unhealthy";
type StoreHealth =
  | { status: "healthy" }
  | { status: "not_configured" }
  | { status: "unhealthy"; error: string };

const STORE_CHECK_TIMEOUT_MS = 5000;

async function checkStore(): Promise<StoreHealth> {
  if (!isStoreConfigured()) return { status: "not_configured" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<{ error: { message: string } }>((resolve) => {
      timer = setTimeout(
        () => resolve({ error: { message: "Store check timed out" } }),
        STORE_CHECK_TIMEOUT_MS,
      );
    });
    const { error } = await Promise.race([
      getStore().from("chat_sessions").select("id").limit(1),
      timeout,
    ]);
    return error
      ? { status: "unhealthy", error: error.message }
      : { status: "healthy" };
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(): Promise<Response> {
  const store = await checkStore();
  const status: HealthStatus =
    store.status === "unhealthy" ? "unhealthy" : "healthy";
  const memory = process.memoryUsage();

  return Response.json(
    {
      status,
      timestamp: new Date().toISOString(),
      uptime: Math.floor(process.uptime()),
      environment: process.env.NODE_ENV || "development",
      checks: {
        server: "healthy",
        // Informational only: heap usage is not a liveness signal in Node.
        memory: {
          heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
          rssMb: Math.round(memory.rss / 1024 / 1024),
        },
        store,
      },
    },
    {
      status: status === "healthy" ? 200 : 503,
      headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
    },
  );
}
