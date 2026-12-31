import type { StoreClient } from "@/lib/store";

const MAX_DESC_LEN = 400;

/** Derive a short description for matching from full skill body / prompt (first line or prefix). */
export function deriveSkillDescriptionFromBody(body: string): string {
  const t = body.trim();
  if (!t) return "";
  const firstLine = (t.split(/\r?\n/)[0] ?? "").trim();
  let desc = (firstLine || t).slice(0, MAX_DESC_LEN);
  if (desc.length < 10) {
    desc = t.slice(0, Math.min(MAX_DESC_LEN, t.length));
  }
  return desc.slice(0, MAX_DESC_LEN);
}

export interface UserSkill {
  id: string;
  user_id: string;
  author_name: string;
  name: string;
  description: string;
  body: string;
  reference: string | null;
  is_shared: boolean;
  is_enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateSkillInput {
  name: string;
  description: string;
  body: string;
  reference?: string | null;
  is_shared?: boolean;
  is_enabled?: boolean;
}

export interface UpdateSkillInput {
  name?: string;
  description?: string;
  body?: string;
  reference?: string | null;
  is_shared?: boolean;
  is_enabled?: boolean;
}

export async function listOwnSkills(store: StoreClient): Promise<UserSkill[]> {
  const { data, error } = await store
    .from("skills")
    .select("*")
    .order("updated_at", { ascending: false });
  if (error) throw new Error(`Failed to list own skills: ${error.message}`);
  return (data ?? []) as UserSkill[];
}

export async function listSharedSkills(
  store: StoreClient,
): Promise<UserSkill[]> {
  const { data, error } = await store
    .from("skills")
    .select("*")
    .eq("is_shared", true)
    .order("updated_at", { ascending: false });
  if (error) throw new Error(`Failed to list shared skills: ${error.message}`);
  return (data ?? []) as UserSkill[];
}

export async function createSkill(
  store: StoreClient,
  userId: string,
  authorName: string,
  input: CreateSkillInput,
): Promise<UserSkill> {
  const { data, error } = await store
    .from("skills")
    .insert({
      user_id: userId,
      author_name: authorName,
      name: input.name,
      description: input.description,
      body: input.body,
      reference: input.reference ?? null,
      is_shared: input.is_shared ?? false,
      is_enabled: input.is_enabled ?? true,
    })
    .select("*")
    .single();
  if (error) throw new Error(`Failed to create skill: ${error.message}`);
  return data as UserSkill;
}

export async function updateSkill(
  store: StoreClient,
  id: string,
  patch: UpdateSkillInput,
): Promise<UserSkill> {
  const { data, error } = await store
    .from("skills")
    .update(patch)
    .eq("id", id)
    .select("*")
    .single();
  if (error) throw new Error(`Failed to update skill: ${error.message}`);
  return data as UserSkill;
}

export async function deleteSkill(
  store: StoreClient,
  id: string,
): Promise<void> {
  const { error } = await store.from("skills").delete().eq("id", id);
  if (error) throw new Error(`Failed to delete skill: ${error.message}`);
}

export async function activateSkill(
  store: StoreClient,
  userId: string,
  skillId: string,
): Promise<void> {
  const { error } = await store.from("skill_activations").upsert(
    {
      user_id: userId,
      skill_id: skillId,
    },
    { onConflict: "user_id,skill_id" },
  );
  if (error) throw new Error(`Failed to activate skill: ${error.message}`);
}

export async function deactivateSkill(
  store: StoreClient,
  userId: string,
  skillId: string,
): Promise<void> {
  const { error } = await store
    .from("skill_activations")
    .delete()
    .eq("user_id", userId)
    .eq("skill_id", skillId);
  if (error) throw new Error(`Failed to deactivate skill: ${error.message}`);
}

export async function listActiveSkillIds(
  store: StoreClient,
  userId: string,
): Promise<string[]> {
  const { data, error } = await store
    .from("skill_activations")
    .select("skill_id")
    .eq("user_id", userId);
  if (error)
    throw new Error(`Failed to list active skill IDs: ${error.message}`);
  return (data ?? []).map((row: { skill_id: string }) => row.skill_id);
}

export async function listUserEnabledSkills(
  store: StoreClient,
  userId: string,
): Promise<UserSkill[]> {
  const ownPromise = store
    .from("skills")
    .select("*")
    .eq("user_id", userId)
    .eq("is_enabled", true);

  const activatedIds = await listActiveSkillIds(store, userId);
  const sharedPromise = activatedIds.length
    ? store
        .from("skills")
        .select("*")
        .in("id", activatedIds)
        .eq("is_shared", true)
        .eq("is_enabled", true)
    : Promise.resolve({ data: [], error: null });

  const [{ data: own, error: ownError }, { data: shared, error: sharedError }] =
    await Promise.all([ownPromise, sharedPromise]);

  if (ownError)
    throw new Error(`Failed to load own enabled skills: ${ownError.message}`);
  if (sharedError)
    throw new Error(
      `Failed to load shared enabled skills: ${sharedError.message}`,
    );

  const seen = new Set<string>();
  const merged: UserSkill[] = [];
  for (const skill of [...(own ?? []), ...(shared ?? [])] as UserSkill[]) {
    if (seen.has(skill.id)) continue;
    seen.add(skill.id);
    merged.push(skill);
  }

  return merged;
}
