/**
 * Canonical event name registry.
 *
 * All call sites import from here, never use raw strings.
 * This makes renaming an event a single-file change and keeps grep-ability high.
 *
 * Convention: noun_verb (object first, then action), all lowercase snake_case.
 */

export const Events = {
  // ── Chat ──────────────────────────────────────────────────────────────────
  CHAT_SESSION_STARTED: "chat_session_started",
  CHAT_SESSION_RESUMED: "chat_session_resumed",
  CHAT_MESSAGE_SENT: "chat_message_sent",
  CHAT_RESPONSE_RECEIVED: "chat_response_received",
  MEMORY_READ: "memory_read",
  MEMORY_FACT_WRITTEN: "memory_fact_written",
  MEMORY_FACT_FORGOTTEN: "memory_fact_forgotten",
  MEMORY_FACT_RESTORED: "memory_fact_restored",
  MEMORY_INCIDENT_UPSERTED: "memory_incident_upserted",
  SANDBOX_DRAFT_PR_OPENED: "sandbox_draft_pr_opened",
  SANDBOX_FIX_LOOP_COMPLETED: "sandbox_fix_loop_completed",

  // ── Skills ─────────────────────────────────────
  SKILL_CREATED: "skill_created",
  SKILL_UPDATED: "skill_updated",
  SKILL_DELETED: "skill_deleted",
  SKILL_SHARED_TOGGLED: "skill_shared_toggled",
  SKILL_ACTIVATED: "skill_activated",
  SKILL_DEACTIVATED: "skill_deactivated",
  SKILL_MATCH_ATTEMPTED: "skill_match_attempted",
  SKILL_MATCHED: "skill_matched",
  SKILL_INJECTED: "skill_injected",
  SKILL_MATCH_FAILED: "skill_match_failed",
} as const;

export type EventName = (typeof Events)[keyof typeof Events];
