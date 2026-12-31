/** Public base URL of this deployment, used for deep links in notifications. */
const DEFAULT_APP_URL = "http://localhost:3000";

export function getAppUrl(
  raw: string | undefined = process.env.MOON_APP_URL,
): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  return trimmed || DEFAULT_APP_URL;
}
