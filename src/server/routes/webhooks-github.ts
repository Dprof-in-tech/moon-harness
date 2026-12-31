import {
  handleGitHubWebhookEvent,
  verifyGitHubWebhookSignature,
} from "@/lib/sandbox/fix-pr";

export async function POST(request: Request): Promise<Response> {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    console.warn("[webhooks/github] GITHUB_WEBHOOK_SECRET is not configured");
    return new Response("GITHUB_WEBHOOK_SECRET is not configured", {
      status: 503,
    });
  }

  const signature = request.headers.get("x-hub-signature-256");
  const body = await request.text();
  if (!verifyGitHubWebhookSignature(body, signature, secret)) {
    return new Response("Invalid signature", { status: 401 });
  }

  const event = request.headers.get("x-github-event") ?? "unknown";
  let payload: unknown;
  try {
    payload = JSON.parse(body) as unknown;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  try {
    const result = await handleGitHubWebhookEvent(event, payload);
    return new Response("ok", { status: result.status ?? 200 });
  } catch (err) {
    console.warn("[webhooks/github] handler error:", (err as Error).message);
    return new Response("handler error", { status: 500 });
  }
}
