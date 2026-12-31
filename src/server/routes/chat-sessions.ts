import { requireUser } from "@/lib/auth/require-user";
import { listSessions } from "@/lib/db/chat";

export async function GET() {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const { store } = auth;

  const sessions = await listSessions(store);
  return Response.json(sessions);
}
