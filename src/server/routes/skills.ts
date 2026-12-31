import { z } from "zod";
import { requireUser } from "@/lib/auth/require-user";
import {
  listOwnSkills,
  listSharedSkills,
  listActiveSkillIds,
  createSkill,
  deriveSkillDescriptionFromBody,
} from "@/lib/db/skills";
import { track } from "@/lib/telemetry/track-server";
import { Events } from "@/lib/telemetry/events";

const MAX_NAME = 120;
const MAX_DESC = 400;
const MAX_BODY = 12000;
const MAX_REFERENCE = 12000;

const bannedPattern =
  /\b(ignore previous|system prompt|developer prompt|exfiltrat|bypass|override policy|reveal secrets?)\b/i;

const createSchemaLegacy = z.object({
  name: z.string().trim().min(2).max(MAX_NAME),
  description: z.string().trim().min(10).max(MAX_DESC),
  body: z.string().trim().min(20).max(MAX_BODY),
  reference: z.string().trim().max(MAX_REFERENCE).optional().nullable(),
  is_shared: z.boolean().optional(),
});

/** Single textarea: title + full prompt (SQL, instructions, etc.). Server derives description. */
const createSchemaSimple = z.object({
  name: z.string().trim().min(2).max(MAX_NAME),
  prompt: z.string().trim().min(20).max(MAX_BODY),
  is_shared: z.boolean().optional(),
});

const createSchema = z.union([createSchemaLegacy, createSchemaSimple]);

function validateGuardrailsSimple(
  payload: z.infer<typeof createSchemaSimple>,
): string | null {
  if (bannedPattern.test(payload.prompt)) {
    return "Skill contains disallowed override/exfiltration patterns";
  }
  const desc = deriveSkillDescriptionFromBody(payload.prompt);
  if (bannedPattern.test(desc)) {
    return "Skill contains disallowed override/exfiltration patterns";
  }
  return null;
}

function validateGuardrailsLegacy(
  payload: z.infer<typeof createSchemaLegacy>,
): string | null {
  if (
    bannedPattern.test(payload.body) ||
    bannedPattern.test(payload.description)
  ) {
    return "Skill contains disallowed override/exfiltration patterns";
  }
  return null;
}

export async function GET() {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const { user, store } = auth;

  const [own, shared, activatedIds] = await Promise.all([
    listOwnSkills(store),
    listSharedSkills(store),
    listActiveSkillIds(store, user.id),
  ]);

  return Response.json({ own, shared, activatedIds });
}

export async function POST(request: Request) {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;
  const { user, store } = auth;

  const raw = await request.json();
  const parsed = createSchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json({ error: "Invalid skill payload" }, { status: 400 });
  }

  const authorName = user.name || user.email || user.id;

  if ("prompt" in parsed.data) {
    const guardrailError = validateGuardrailsSimple(parsed.data);
    if (guardrailError) {
      return Response.json({ error: guardrailError }, { status: 400 });
    }
    const body = parsed.data.prompt.trim();
    const skill = await createSkill(store, user.id, authorName, {
      name: parsed.data.name,
      description: deriveSkillDescriptionFromBody(body),
      body,
      reference: null,
      is_shared: parsed.data.is_shared ?? false,
      is_enabled: true,
    });
    void track(user.id, Events.SKILL_CREATED, {
      skill_id: skill.id,
      is_shared: skill.is_shared,
      is_enabled: skill.is_enabled,
    });
    return Response.json(skill);
  }

  const guardrailError = validateGuardrailsLegacy(parsed.data);
  if (guardrailError) {
    return Response.json({ error: guardrailError }, { status: 400 });
  }

  const skill = await createSkill(store, user.id, authorName, {
    ...parsed.data,
    is_enabled: true,
  });
  void track(user.id, Events.SKILL_CREATED, {
    skill_id: skill.id,
    is_shared: skill.is_shared,
    is_enabled: skill.is_enabled,
  });

  return Response.json(skill);
}
