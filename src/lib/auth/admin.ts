/** Admin allowlist from ADMIN_EMAILS (comma-separated). Empty allows no one. */
export function getAdminEmails(
  raw: string | undefined = process.env.ADMIN_EMAILS,
): string[] {
  return (raw ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return getAdminEmails().includes(email.trim().toLowerCase());
}
