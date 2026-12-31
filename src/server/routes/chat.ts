import { requireUser } from "@/lib/auth/require-user";
import { chatStreamResponseHeaders, ChatStreamWriter } from "@/lib/chat/sse";
import { runChatStream } from "@/lib/chat/stream-handler";
import type { ConversationMessage } from "@/types";

// Sandbox tools may cold-create a GCP VM (~2 min) and sandbox_wait_ready can
// block up to 10 min while tooling installs. Docker/standalone has no hard cap;
// on Vercel this is clamped to the plan maximum (800s on Pro).

export async function POST(request: Request) {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const { user, store } = auth;

  const body = (await request.json()) as {
    query: string;
    history?: ConversationMessage[];
    session_id?: string;
  };

  const { query, session_id } = body;
  const history = (body.history ?? []).slice(-20);

  if (!query?.trim()) {
    return Response.json({ error: "Query is required" }, { status: 400 });
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const writer = new ChatStreamWriter(controller);
      try {
        await runChatStream(writer, {
          user,
          store,
          query,
          history,
          sessionId: session_id,
        });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, { headers: chatStreamResponseHeaders() });
}
