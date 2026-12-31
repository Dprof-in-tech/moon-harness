import type { StoreClient } from "@/lib/store";

export interface ChatSession {
  id: string;
  user_id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface ChatMessage {
  id: string;
  session_id: string;
  role: "user" | "assistant";
  content: string;
  sources: Array<{ title: string; url: string }> | null;
  created_at: string;
}

// ── Sessions ──────────────────────────────────────────────────────────────────

export async function createSession(
  store: StoreClient,
  userId: string,
  title: string,
): Promise<ChatSession> {
  const { data, error } = await store
    .from("chat_sessions")
    .insert({ user_id: userId, title })
    .select()
    .single();
  if (error) throw new Error(`Failed to create session: ${error.message}`);
  return data as ChatSession;
}

export async function updateSessionTitle(
  store: StoreClient,
  id: string,
  title: string,
): Promise<void> {
  const { error } = await store
    .from("chat_sessions")
    .update({ title })
    .eq("id", id);
  if (error)
    throw new Error(`Failed to update session title: ${error.message}`);
}

/** List the user's sessions, newest first. */
export async function listSessions(
  store: StoreClient,
  limit = 30,
): Promise<ChatSession[]> {
  const { data, error } = await store
    .from("chat_sessions")
    .select("id, user_id, title, created_at, updated_at")
    .order("updated_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Failed to list sessions: ${error.message}`);
  return (data ?? []) as ChatSession[];
}

export async function getSession(
  store: StoreClient,
  id: string,
): Promise<ChatSession | null> {
  const { data, error } = await store
    .from("chat_sessions")
    .select()
    .eq("id", id)
    .single();
  if (error) return null;
  return data as ChatSession;
}

export async function deleteSession(
  store: StoreClient,
  id: string,
): Promise<void> {
  const { error } = await store.from("chat_sessions").delete().eq("id", id);
  if (error) throw new Error(`Failed to delete session: ${error.message}`);
}

// ── Messages ──────────────────────────────────────────────────────────────────

export async function getMessages(
  store: StoreClient,
  sessionId: string,
  options?: { limit?: number },
): Promise<ChatMessage[]> {
  if (options?.limit) {
    const { data, error } = await store
      .from("chat_messages")
      .select()
      .eq("session_id", sessionId)
      .order("created_at", { ascending: false })
      .limit(options.limit);
    if (error) throw new Error(`Failed to get messages: ${error.message}`);
    return ((data ?? []) as ChatMessage[]).reverse();
  }

  const { data, error } = await store
    .from("chat_messages")
    .select()
    .eq("session_id", sessionId)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`Failed to get messages: ${error.message}`);
  return (data ?? []) as ChatMessage[];
}

export async function appendMessage(
  store: StoreClient,
  sessionId: string,
  role: "user" | "assistant",
  content: string,
  sources?: Array<{ title: string; url: string }>,
): Promise<ChatMessage> {
  const { data, error } = await store
    .from("chat_messages")
    .insert({
      session_id: sessionId,
      role,
      content,
      sources: sources ?? null,
    })
    .select()
    .single();
  if (error) throw new Error(`Failed to append message: ${error.message}`);
  return data as ChatMessage;
}

// ── Title generation ──────────────────────────────────────────────────────────

/**
 * Derive a short title from the first user message.
 * Keeps the first 60 chars of the message; no LLM call needed.
 */
export function deriveTitleFromMessage(content: string): string {
  const clean = content.trim().replace(/\s+/g, " ");
  return clean.length > 60 ? clean.slice(0, 57) + "…" : clean;
}
