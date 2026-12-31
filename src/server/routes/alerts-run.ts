import { requireAdmin } from "@/lib/auth/require-user";
import { alertsQueue } from "@/lib/jobs/queue";
import type { AlertJobData } from "@/types";

/** Run alert checks now (admin only). Body: `{ "checks": ["id"] }`, optional. */
export async function POST(request: Request): Promise<Response> {
  const auth = await requireAdmin();
  if (!auth.ok) return auth.response;

  const body = (await request.json().catch(() => ({}))) as {
    checks?: unknown;
  };
  const checks = Array.isArray(body.checks)
    ? body.checks.filter((id): id is string => typeof id === "string")
    : undefined;

  const payload: AlertJobData = {
    triggeredAt: new Date().toISOString(),
    ...(checks?.length ? { checks } : {}),
  };
  const job = await alertsQueue.add("run-alerts", payload);
  return Response.json(
    { jobId: job.id, checks: checks ?? "all" },
    { status: 202 },
  );
}
