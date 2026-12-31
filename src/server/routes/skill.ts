import { z } from "zod";
import { requireUser } from "@/lib/auth/require-user";
import {
  deleteSkill,
  deriveSkillDescriptionFromBody,
  updateSkill,
} from "@/lib/db/skills";
import { track } from "@/lib/telemetry/track-server";
import { Events } from "@/lib/telemetry/events";

const MAX_NAME = 120;
const MAX_DESC = 400;
const MAX_BODY = 12000;
const MAX_REFERENCE = 12000;

const bannedPattern =
  /\b(ignore previous|system prompt|developer prompt|exfiltrat|bypass|override policy|reveal secrets?)\b/i;

const patchSchema = z
  .object({
    name: z.string().trim().min(2).max(MAX_NAME).optional(),
    description: z.string().trim().min(10).max(MAX_DESC).optional(),
    body: z.string().trim().min(20).max(MAX_BODY).optional(),
    /** Single-field update: replaces body + description (derived). */
    prompt: z.string().trim().min(20).max(MAX_BODY).optional(),
    reference: z.string().trim().max(MAX_REFERENCE).nullable().optional(),
    is_shared: z.boolean().optional(),
  })
  .strict()
  .refine((d) => !(d.body !== undefined && d.prompt !== undefined), {
    message: "Cannot set both body and prompt",
  });

function validateGuardrails(
  payload: z.infer<typeof patchSchema>,
): string | null {
  if (payload.body && bannedPattern.test(payload.body)) {
    return "Skill body contains disallowed override/exfiltration patterns";
  }
  if (payload.prompt && bannedPattern.test(payload.prompt)) {
    return "Skill body contains disallowed override/exfiltration patterns";
  }
  if (payload.prompt) {
    const desc = deriveSkillDescriptionFromBody(payload.prompt);
    if (bannedPattern.test(desc)) {
      return "Skill description contains disallowed override/exfiltration patterns";
    }
  }
  if (payload.description && bannedPattern.test(payload.description)) {
    return "Skill description contains disallowed override/exfiltration patterns";
  }
  return null;
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const { user, store } = auth;

  const { id } = await context.params;
  const parsed = patchSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid skill update payload" },
      { status: 400 },
    );
  }

  const guardrailError = validateGuardrails(parsed.data);
  if (guardrailError) {
    return Response.json({ error: guardrailError }, { status: 400 });
  }

  const { prompt, ...rest } = parsed.data;
  const patch =
    prompt !== undefined
      ? {
          ...rest,
          body: prompt.trim(),
          description: deriveSkillDescriptionFromBody(prompt),
          reference: null,
        }
      : rest;

  const updated = await updateSkill(store, id, patch);
  void track(user.id, Events.SKILL_UPDATED, {
    skill_id: id,
    is_shared: updated.is_shared,
    is_enabled: updated.is_enabled,
  });

  if (parsed.data.is_shared !== undefined) {
    void track(user.id, Events.SKILL_SHARED_TOGGLED, {
      skill_id: id,
      is_shared: parsed.data.is_shared,
    });
  }

  return Response.json(updated);
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const { user, store } = auth;

  const { id } = await context.params;
  await deleteSkill(store, id);
  void track(user.id, Events.SKILL_DELETED, { skill_id: id });

  return Response.json({ ok: true });
}
