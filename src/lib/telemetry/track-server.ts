/**
 * Server-side telemetry tracker.
 *
 * Writes each event to the store's `events` table (fire-and-forget).
 *
 * CRITICAL: track() is synchronous and never throws. Call it with `void` -
 * telemetry must never add latency or break the main request path.
 *
 *   void track(userId, Events.SKILL_MATCHED, { skill_id })
 */

import { getStore } from "@/lib/store";
import type { EventName } from "./events";

export function track(
  userId: string | null,
  event: EventName | string,
  properties: Record<string, unknown> = {},
  sessionId?: string,
): void {
  try {
    const row = {
      user_id: userId,
      event,
      properties,
      session_id: sessionId ?? null,
    };

    // Store write (system store)
    void Promise.resolve(getStore().from("events").insert(row)).catch(
      (err: unknown) => console.error("[telemetry] Store write failed:", err),
    );
  } catch (err: unknown) {
    console.error("[telemetry] track failed:", err);
  }
}
