/**
 * Notifier adapter: how the harness tells people something happened (an
 * alert fired, a case note needs confirming, a draft PR opened).
 *
 * The harness knows nothing about Slack, email or pagers. A host supplies one
 * function with `configureNotifier()`. With no notifier configured,
 * `NOTIFY_WEBHOOK_URL` turns on the built-in one, which POSTs the
 * notification as JSON (the `text` field makes it work with Slack-style
 * incoming webhooks as is). With neither, notifications are dropped.
 */

export type NotificationKind =
  | "alert"
  | "report"
  | "case_note.draft"
  | "sandbox.draft_pr"
  | "sandbox.draft_pr_ci";

export interface Notification {
  kind: NotificationKind;
  title: string;
  /** Plain-text body, ready to show to a person. */
  text: string;
  /** The harness user this concerns, when there is one. */
  userId?: string;
  /** Structured details for notifiers that render their own message. */
  data?: Record<string, unknown>;
}

export type Notifier = (notification: Notification) => Promise<void>;

export interface NotifyResult {
  delivered: boolean;
  reason?: string;
}

const WEBHOOK_TIMEOUT_MS = 10_000;

let configured: Notifier | null = null;

/** Install the notifier. Pass null to go back to the environment default. */
export function configureNotifier(notifier: Notifier | null): void {
  configured = notifier;
}

/** POSTs each notification as JSON to one URL. */
export function webhookNotifier(url: string): Notifier {
  return async (notification) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...notification,
        text: `${notification.title}\n${notification.text}`,
        body: notification.text,
      }),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`notify webhook returned ${response.status}`);
    }
  };
}

function resolveNotifier(): Notifier | null {
  if (configured) return configured;
  const url = process.env.NOTIFY_WEBHOOK_URL?.trim();
  return url ? webhookNotifier(url) : null;
}

export function isNotifierConfigured(): boolean {
  return resolveNotifier() !== null;
}

/** Deliver a notification. Never throws: a failed delivery is reported. */
export async function notify(
  notification: Notification,
): Promise<NotifyResult> {
  const notifier = resolveNotifier();
  if (!notifier) return { delivered: false, reason: "no_notifier" };
  try {
    await notifier(notification);
    return { delivered: true };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[notify] ${notification.kind} failed:`, reason);
    return { delivered: false, reason };
  }
}
