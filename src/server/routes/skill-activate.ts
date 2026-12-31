import { requireUser } from "@/lib/auth/require-user";
import { activateSkill, deactivateSkill } from "@/lib/db/skills";
import { track } from "@/lib/telemetry/track-server";
import { Events } from "@/lib/telemetry/events";

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const { user, store } = auth;

  const { id } = await context.params;
  await activateSkill(store, user.id, id);
  void track(user.id, Events.SKILL_ACTIVATED, { skill_id: id });
  return Response.json({ ok: true });
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const { user, store } = auth;

  const { id } = await context.params;
  await deactivateSkill(store, user.id, id);
  void track(user.id, Events.SKILL_DEACTIVATED, { skill_id: id });
  return Response.json({ ok: true });
}
