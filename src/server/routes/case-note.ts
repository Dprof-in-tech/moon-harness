import { isAdminEmail } from "@/lib/auth/admin";
import { requireUser } from "@/lib/auth/require-user";
import {
  CASE_NOTE_REASON_DRAFT_NOT_FOUND,
  canActOnCaseNoteDraft,
  confirmCaseNote,
  dismissCaseNote,
} from "@/lib/memory";

/**
 * Confirm or dismiss a case note draft. A draft is never used in answers
 * until a person confirms it: its owner, or an admin.
 */
export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string; action: string }> },
): Promise<Response> {
  const auth = await requireUser();
  if (!auth.ok) return auth.response;

  const { id, action } = await context.params;
  if (action !== "confirm" && action !== "dismiss") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  const check = await canActOnCaseNoteDraft({
    noteId: id,
    userId: auth.user.id,
    isAdmin: isAdminEmail(auth.user.email),
  });
  if (!check.allowed) {
    const notFound = check.reason === CASE_NOTE_REASON_DRAFT_NOT_FOUND;
    return Response.json(
      { error: check.reason },
      { status: notFound ? 404 : 403 },
    );
  }

  const result =
    action === "confirm"
      ? await confirmCaseNote({ noteId: id, confirmerUserId: auth.user.id })
      : await dismissCaseNote({ noteId: id, actorUserId: auth.user.id });
  if (!result.ok) {
    const notFound = result.reason === CASE_NOTE_REASON_DRAFT_NOT_FOUND;
    return Response.json(
      { error: result.reason },
      { status: notFound ? 404 : 500 },
    );
  }
  return Response.json({
    id,
    status: action === "confirm" ? "confirmed" : "retired",
  });
}
