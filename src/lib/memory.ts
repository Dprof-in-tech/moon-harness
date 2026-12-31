/**
 * Cross-channel memory: durable prefs + incident pointer index.
 * Transcripts stay in chat_sessions/chat_messages — this module only links
 * and retrieves slices. See docs/moon-teammate-roadmap.md.
 */

import { randomUUID } from "crypto";
import { tool } from "ai";
import { z } from "zod";
import { notify } from "@/lib/notify";
import { getStore, type SqlRow } from "@/lib/store";
import type { ChatStreamToolOutput } from "@/lib/chat/sse";
import { domainPack } from "@/domain";
import { Events } from "@/lib/telemetry/events";
import { track } from "@/lib/telemetry/track-server";

const ORDER_UUID_RE =
  /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const ORDER_UUID_ONLY_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_UUID_ONLY_RE = ORDER_UUID_ONLY_RE;

/** Max active (non-forgotten) durable facts per user — enforced on write. */
export const MAX_ACTIVE_DURABLE_FACTS = 20;

const MAX_FACT_CHARS = 200;
const MAX_CATEGORY_CHARS = 40;
const MAX_MESSAGE_CHARS = 500;
const MAX_BLOCK_CHARS = 4000;
const MAX_METADATA_KEYS = 20;
const MAX_METADATA_JSON_CHARS = 2000;
const SLICES_PER_SESSION = 6;
const MAX_LINKED_SESSIONS = 8;
const MAX_MERGED_SESSIONS = MAX_LINKED_SESSIONS * 2;
const MAX_ORDER_CANDIDATES = 5;
const INCIDENT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_OUTCOME_SUMMARY_CHARS = 160;
const MAX_OUTCOMES_PER_BUNDLE = 50;
const MAX_CASE_NOTE_SIGNATURE_CHARS = 200;
const MAX_CASE_NOTE_TEXT_CHARS = 2000;
const MAX_CASE_NOTE_TELL_CHARS = 1000;
const MAX_CASE_NOTE_ATTEMPTS = 30;
const CASE_NOTE_DRAFT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CASE_NOTE_CONFIRMED_TTL_MS = 365 * 24 * 60 * 60 * 1000;
/** Auto-retire confirmed notes after this many consecutive misses (default). */
export const CASE_NOTE_AUTO_RETIRE_MISSES = 3;
const TRUNC_SUFFIX = "… [truncated]";

/** Stage 2 case note statuses — app-enforced enum. */
export const CASE_NOTE_STATUSES = ["draft", "confirmed", "retired"] as const;
export type CaseNoteStatus = (typeof CASE_NOTE_STATUSES)[number];

/** Stage 1b outcome kinds — app-enforced allowlist. */
export const INCIDENT_OUTCOME_KINDS = [
  "sandbox_draft_pr_opened",
  "sandbox_draft_pr_ci",
  "sandbox_session_opened",
  "support_debug_attempt",
] as const;

export type IncidentOutcomeKind = (typeof INCIDENT_OUTCOME_KINDS)[number];

const INCIDENT_OUTCOME_KIND_SET = new Set<string>(INCIDENT_OUTCOME_KINDS);

/** Allowlisted payload keys per outcome kind (sanitized like decision-trace details). */
const OUTCOME_PAYLOAD_KEYS: Record<IncidentOutcomeKind, ReadonlySet<string>> = {
  sandbox_draft_pr_opened: new Set(["repo", "branch", "pr_number", "pr_url"]),
  sandbox_draft_pr_ci: new Set([
    "conclusion",
    "pr_url",
    "check_suite_id",
    "pr_number",
  ]),
  sandbox_session_opened: new Set(["sandbox_session_id"]),
  support_debug_attempt: new Set([]),
};

const OUTCOME_CI_CONCLUSIONS = new Set([
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
]);

const OUTCOME_STRING_CAPS: Record<string, number> = {
  repo: 64,
  branch: 80,
  pr_url: 120,
  conclusion: 32,
  disposition: 40,
  verdict: 64,
  action_kind: 48,
  detail: 120,
  sandbox_session_id: 80,
};

const OUTCOME_DEFAULT_STRING_CAP = 64;

function isNonEmptyString(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

function isSessionUuid(value: string | undefined): value is string {
  return isNonEmptyString(value) && SESSION_UUID_ONLY_RE.test(value);
}

function detectEntityIds(text: string): string[] {
  const ids: string[] = [];
  const re = new RegExp(ORDER_UUID_RE.source, ORDER_UUID_RE.flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    ids.push(match[1].toLowerCase());
  }
  return ids;
}

/** Prevent stored text from injecting fake prompt section breaks. */
function sanitizeForPrompt(text: string): string {
  return text
    .replace(/[\r\n\u2028\u2029]/g, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function truncate(text: string, max: number): string {
  const sanitized = sanitizeForPrompt(text.trim());
  const chars = [...sanitized];
  if (chars.length <= max) return sanitized;
  const suffixLen = [...TRUNC_SUFFIX].length;
  const keep = Math.max(0, max - suffixLen);
  return `${chars.slice(0, keep).join("")}${TRUNC_SUFFIX}`;
}

function joinUnderBudget(parts: string[]): string {
  const kept = [...parts];
  while (kept.join("\n\n").length > MAX_BLOCK_CHARS && kept.length > 1) {
    kept.pop();
  }
  const block = kept.join("\n\n");
  return block.length <= MAX_BLOCK_CHARS
    ? block
    : truncate(block, MAX_BLOCK_CHARS);
}

function uniqueSessionIds(sessionIds: string[]): string[] {
  const unique: string[] = [];
  for (const id of sessionIds) {
    if (!isNonEmptyString(id)) continue;
    const lower = id.toLowerCase();
    const idx = unique.findIndex((x) => x.toLowerCase() === lower);
    if (idx >= 0) unique.splice(idx, 1);
    unique.push(id);
  }
  return unique;
}

function capSessionIds(sessionIds: string[]): {
  shown: string[];
  total: number;
} {
  const unique = uniqueSessionIds(sessionIds);
  return {
    shown: unique.slice(-MAX_LINKED_SESSIONS),
    total: unique.length,
  };
}

/** Dedupe session ids (case-insensitive), keep order, cap at MAX_MERGED_SESSIONS. */
function mergeSessionIds(existing: string[], sessionId?: string): string[] {
  const unique = uniqueSessionIds(
    sessionId ? [...existing, sessionId] : [...existing],
  );
  return unique.length > MAX_MERGED_SESSIONS
    ? unique.slice(-MAX_MERGED_SESSIONS)
    : unique;
}

function sessionAlreadyLinked(
  sessionIds: string[],
  sessionId: string,
): boolean {
  const lower = sessionId.toLowerCase();
  return sessionIds.some((id) => id.toLowerCase() === lower);
}

function metadataEntryFits(key: string, value: unknown): boolean {
  return JSON.stringify({ [key]: value }).length <= MAX_METADATA_JSON_CHARS;
}

/** Shed newest keys first; omit single entries that alone exceed the JSON cap. */
function capMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const entries = Object.entries(metadata)
    .slice(0, MAX_METADATA_KEYS)
    .filter(([key, value]) => metadataEntryFits(key, value));

  while (
    entries.length > 0 &&
    JSON.stringify(Object.fromEntries(entries)).length > MAX_METADATA_JSON_CHARS
  ) {
    entries.pop();
  }

  return Object.fromEntries(entries);
}

function incidentExpiresAt(): string {
  return new Date(Date.now() + INCIDENT_TTL_MS).toISOString();
}

function formatSessionIdsLine(shown: string[], total: number): string {
  const suffix = total > shown.length ? ` (+${total - shown.length} more)` : "";
  return `Sessions: ${shown.join(", ")}${suffix}`;
}

interface DurableFact {
  category: string;
  content: string;
}

export interface ListedDurableFact {
  id: string;
  category: string;
  content: string;
  /** Present when listed via include_forgotten. */
  forgotten?: boolean;
}

export type RestoreDurableFactResult =
  | {
      ok: true;
      id: string;
      category: string;
      content: string;
      evicted?: EvictedDurableFact[];
    }
  | { ok: false; error: string };

export interface EvictedDurableFact {
  id: string;
  category: string;
  content: string;
}

export type WriteDurableFactResult =
  | { ok: true; id: string; evicted?: EvictedDurableFact[] }
  | { ok: false; error: string };

type FactsClient = ReturnType<typeof getStore>;

async function countActiveFacts(
  client: FactsClient,
  userId: string,
): Promise<number | null> {
  const { count, error } = await client
    .from("moon_durable_facts")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("forgotten_at", null);
  if (error) {
    console.warn("[memory] countActiveFacts failed:", error.message);
    return null;
  }
  return count ?? 0;
}

async function findActiveDuplicateId(
  client: FactsClient,
  userId: string,
  category: string,
  content: string,
): Promise<
  { status: "found"; id: string } | { status: "missing" } | { status: "error" }
> {
  const { data, error } = await client
    .from("moon_durable_facts")
    .select("id")
    .eq("user_id", userId)
    .eq("category", category)
    .eq("content", content)
    .is("forgotten_at", null)
    .limit(1)
    .maybeSingle();
  if (error) {
    console.warn("[memory] findActiveDuplicateId failed:", error.message);
    return { status: "error" };
  }
  if (data?.id) return { status: "found", id: data.id as string };
  return { status: "missing" };
}

async function evictOldestActiveFacts(
  client: FactsClient,
  userId: string,
  count: number,
): Promise<EvictedDurableFact[]> {
  if (count <= 0) return [];

  const evicted: EvictedDurableFact[] = [];
  for (let i = 0; i < count; i++) {
    const { data: oldest, error: readError } = await client
      .from("moon_durable_facts")
      .select("id, category, content")
      .eq("user_id", userId)
      .is("forgotten_at", null)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (readError) {
      console.warn(
        "[memory] evictOldestActiveFacts read failed:",
        readError.message,
      );
      break;
    }
    if (!oldest?.id) break;

    const { data, error } = await client
      .from("moon_durable_facts")
      .update({ forgotten_at: new Date().toISOString() })
      .eq("id", oldest.id)
      .eq("user_id", userId)
      .is("forgotten_at", null)
      .select("id");

    if (error) {
      console.warn(
        "[memory] evictOldestActiveFacts update failed:",
        error.message,
      );
      break;
    }
    if ((data ?? []).length === 0) break;

    const fact: EvictedDurableFact = {
      id: oldest.id as string,
      category: (oldest.category as string) || "preference",
      content: oldest.content as string,
    };
    evicted.push(fact);
    track(userId, Events.MEMORY_FACT_FORGOTTEN, {
      fact_id: fact.id,
      reason: "cap_eviction",
    });
  }
  return evicted;
}

/**
 * Trim active rows to cap after insert. Parallel memory_remember calls can
 * briefly overshoot before this runs (app-level TOCTOU; no DB RPC). A second
 * exact count + oldest eviction loop here keeps the returned set at cap.
 */
async function trimActiveFactsToCap(
  client: FactsClient,
  userId: string,
): Promise<EvictedDurableFact[]> {
  const evicted: EvictedDurableFact[] = [];
  for (;;) {
    const activeCount = await countActiveFacts(client, userId);
    if (activeCount === null || activeCount <= MAX_ACTIVE_DURABLE_FACTS) break;
    const batch = await evictOldestActiveFacts(
      client,
      userId,
      activeCount - MAX_ACTIVE_DURABLE_FACTS,
    );
    if (batch.length === 0) break;
    evicted.push(...batch);
  }
  return evicted;
}

interface IncidentBundle {
  entity_id: string;
  incident_id: string | null;
  chat_session_ids: string[];
  metadata: Record<string, unknown>;
}

interface IncidentBundleRow extends IncidentBundle {
  user_id: string | null;
  expires_at: string;
}

interface ChatMessageRow {
  role: string;
  content: string;
}

/**
 * True when the id names a real record in the deployment's own data. Fails
 * closed: no hook in the domain pack, or a failing lookup, means "no".
 */
async function incidentEntityExists(entityId: string): Promise<boolean> {
  const entityExists = domainPack.incidents?.entityExists;
  if (!entityExists) return false;
  try {
    return await entityExists(entityId);
  } catch (err) {
    console.warn(
      "[memory] incidents.entityExists failed:",
      (err as Error).message,
    );
    return false;
  }
}

async function listDurableFacts(userId: string): Promise<DurableFact[]> {
  const listed = await listUserDurableFacts(userId);
  return listed.map(({ category, content }) => ({ category, content }));
}

/** Durable facts for a user (includes id for forget/list/restore tools). */
export async function listUserDurableFacts(
  userId: string,
  options?: { includeForgotten?: boolean },
): Promise<ListedDurableFact[]> {
  if (!isNonEmptyString(userId)) return [];

  let query = getStore()
    .from("moon_durable_facts")
    .select("id, category, content, forgotten_at")
    .eq("user_id", userId);

  if (!options?.includeForgotten) {
    query = query.is("forgotten_at", null);
  }

  const { data, error } = await query
    .order("created_at", { ascending: false })
    .limit(
      options?.includeForgotten
        ? MAX_ACTIVE_DURABLE_FACTS * 2
        : MAX_ACTIVE_DURABLE_FACTS,
    );
  if (error) {
    console.warn("[memory] listUserDurableFacts failed:", error.message);
    return [];
  }
  return (data ?? []).map((row: SqlRow) => ({
    id: row.id as string,
    category: row.category as string,
    content: row.content as string,
    ...(row.forgotten_at ? { forgotten: true } : {}),
  }));
}

/** Provenance for a sandbox fix-loop PR stored on an incident bundle. */
export async function resolveSandboxFixPrProvenanceFromBundle(
  prUrl: string,
): Promise<{
  userId: string;
  chatSessionId?: string;
  entityId?: string;
  prUrl: string;
} | null> {
  const normalized = prUrl.trim().replace(/\/+$/, "").toLowerCase();
  const now = new Date().toISOString();
  const { data, error } = await getStore()
    .from("moon_incident_bundles")
    .select("user_id, entity_id, chat_session_ids, metadata")
    .gt("expires_at", now)
    .contains("metadata", { sandbox_fix_pr_url: prUrl })
    .order("updated_at", { ascending: false })
    .limit(1);

  if (error) {
    console.warn(
      "[memory] resolveSandboxFixPrProvenanceFromBundle failed:",
      error.message,
    );
    return null;
  }
  const row = data?.[0] as
    | {
        user_id?: string;
        entity_id?: string;
        chat_session_ids?: string[] | null;
        metadata?: Record<string, unknown> | null;
      }
    | undefined;
  if (!row?.user_id) return null;

  const metadata = row.metadata ?? {};
  const storedUrl =
    typeof metadata.sandbox_fix_pr_url === "string"
      ? metadata.sandbox_fix_pr_url
      : prUrl;
  if (storedUrl.trim().replace(/\/+$/, "").toLowerCase() !== normalized) {
    return null;
  }

  const sessionIds = row.chat_session_ids ?? [];
  const sandboxSessionId =
    typeof metadata.sandbox_session_id === "string"
      ? metadata.sandbox_session_id
      : undefined;

  return {
    userId: row.user_id,
    chatSessionId: sandboxSessionId ?? sessionIds.at(-1),
    entityId: row.entity_id,
    prUrl: storedUrl,
  };
}

export function sanitizeOutcomeKind(kind: string): IncidentOutcomeKind | null {
  const normalized = kind.trim();
  return INCIDENT_OUTCOME_KIND_SET.has(normalized)
    ? (normalized as IncidentOutcomeKind)
    : null;
}

function sanitizeOutcomeSummary(summary: string | undefined): string | null {
  if (!isNonEmptyString(summary)) return null;
  const sanitized = sanitizeForPrompt(summary.trim());
  if (!sanitized) return null;
  return truncate(sanitized, MAX_OUTCOME_SUMMARY_CHARS);
}

export function sanitizeOutcomePayload(
  kind: IncidentOutcomeKind,
  payload: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  const allowed = OUTCOME_PAYLOAD_KEYS[kind];
  const out: Record<string, string | number | boolean> = {};
  if (!payload) return out;

  for (const [key, value] of Object.entries(payload)) {
    if (!allowed.has(key) || value === undefined || value === null) continue;
    if (key === "conclusion") {
      if (
        typeof value === "string" &&
        OUTCOME_CI_CONCLUSIONS.has(value.trim())
      ) {
        out.conclusion = value.trim();
      }
      continue;
    }
    if (key === "pr_number" || key === "check_suite_id") {
      if (typeof value === "number" && Number.isFinite(value)) {
        out[key] = Math.trunc(value);
      }
      continue;
    }
    if (typeof value === "boolean" || typeof value === "number") {
      out[key] = value;
      continue;
    }
    if (typeof value === "string") {
      const cap = OUTCOME_STRING_CAPS[key] ?? OUTCOME_DEFAULT_STRING_CAP;
      const sanitized = sanitizeForPrompt(value.trim());
      if (sanitized) out[key] = sanitized.slice(0, cap);
    }
  }
  return out;
}

export interface IncidentOutcome {
  id: string;
  kind: IncidentOutcomeKind;
  summary: string | null;
  payload: Record<string, string | number | boolean>;
  recorded_at: string;
}

export type RecordIncidentOutcomeInput = {
  kind: string;
  summary?: string;
  payload?: Record<string, unknown>;
} & (
  | { entityId: string; userId: string }
  | { bundleId: string; userId: string }
);

function normalizeBundleEntityId(
  input: RecordIncidentOutcomeInput,
): { entityId: string; userId: string } | null {
  const userId = input.userId;
  if (!isNonEmptyString(userId)) return null;
  const rawEntityId = "entityId" in input ? input.entityId : input.bundleId;
  if (!isNonEmptyString(rawEntityId)) return null;
  const entityId = rawEntityId.toLowerCase();
  if (!ORDER_UUID_ONLY_RE.test(entityId)) return null;
  return { entityId, userId };
}

async function trimBundleOutcomesToCap(
  client: ReturnType<typeof getStore>,
  entityId: string,
  userId: string,
): Promise<void> {
  const { count, error: countError } = await client
    .from("moon_incident_outcomes")
    .select("id", { count: "exact", head: true })
    .eq("entity_id", entityId)
    .eq("user_id", userId);
  if (countError || count == null || count <= MAX_OUTCOMES_PER_BUNDLE) return;

  const excess = count - MAX_OUTCOMES_PER_BUNDLE;
  const { data: oldest, error: readError } = await client
    .from("moon_incident_outcomes")
    .select("id")
    .eq("entity_id", entityId)
    .eq("user_id", userId)
    .order("recorded_at", { ascending: true })
    .limit(excess);
  if (readError || !oldest?.length) return;

  const ids = oldest.map((row: SqlRow) => row.id as string);
  const { error: deleteError } = await client
    .from("moon_incident_outcomes")
    .delete()
    .in("id", ids);
  if (deleteError) {
    console.warn(
      "[memory] trimBundleOutcomesToCap failed:",
      deleteError.message,
    );
  }
}

/**
 * Record a structured incident outcome breadcrumb. Resolves owned bundle;
 * fail-closed if none / not owned / expired. Never throws into callers.
 */
export async function recordIncidentOutcome(
  input: RecordIncidentOutcomeInput,
): Promise<boolean> {
  try {
    const resolved = normalizeBundleEntityId(input);
    if (!resolved) {
      console.warn("[memory] recordIncidentOutcome: invalid input");
      return false;
    }

    const kind = sanitizeOutcomeKind(input.kind);
    if (!kind) {
      console.warn("[memory] recordIncidentOutcome: disallowed kind");
      return false;
    }

    const bundle = await getIncidentBundle(resolved.entityId, resolved.userId);
    if (!bundle) return false;

    const client = getStore();
    const row = {
      entity_id: resolved.entityId,
      user_id: resolved.userId,
      kind,
      summary: sanitizeOutcomeSummary(input.summary),
      payload: sanitizeOutcomePayload(kind, input.payload),
      expires_at: incidentExpiresAt(),
    };

    const { error } = await client.from("moon_incident_outcomes").insert(row);
    if (error) {
      console.warn(
        "[memory] recordIncidentOutcome insert failed:",
        error.message,
      );
      return false;
    }

    await trimBundleOutcomesToCap(client, resolved.entityId, resolved.userId);
    return true;
  } catch (err) {
    console.warn(
      "[memory] recordIncidentOutcome unexpected:",
      (err as Error).message,
    );
    return false;
  }
}

/** Ownership-checked read of outcome breadcrumbs for Stage 2 assembly. */
export async function listIncidentOutcomes(
  bundleId: string,
  userId: string,
): Promise<IncidentOutcome[]> {
  if (!isNonEmptyString(userId)) return [];
  const entityId = bundleId.trim().toLowerCase();
  if (!ORDER_UUID_ONLY_RE.test(entityId)) return [];

  const bundle = await getIncidentBundle(entityId, userId);
  if (!bundle) return [];

  const { data, error } = await getStore()
    .from("moon_incident_outcomes")
    .select("id, kind, summary, payload, recorded_at")
    .eq("entity_id", entityId)
    .eq("user_id", userId)
    .gt("expires_at", new Date().toISOString())
    .order("recorded_at", { ascending: false })
    .limit(MAX_OUTCOMES_PER_BUNDLE);

  if (error) {
    console.warn("[memory] listIncidentOutcomes failed:", error.message);
    return [];
  }

  return (data ?? [])
    .map((row: SqlRow) => {
      const kind = sanitizeOutcomeKind(row.kind as string);
      if (!kind) return null;
      return {
        id: row.id as string,
        kind,
        summary: isNonEmptyString(row.summary as string | null | undefined)
          ? sanitizeOutcomeSummary(row.summary as string)
          : null,
        payload: sanitizeOutcomePayload(
          kind,
          (row.payload as Record<string, unknown>) ?? {},
        ),
        recorded_at: row.recorded_at as string,
      };
    })
    .filter(
      (row: IncidentOutcome | null): row is IncidentOutcome => row !== null,
    );
}

/** Purge expired outcome rows — hitch onto weekly decision self-report job. */
export async function purgeExpiredIncidentOutcomes(): Promise<number> {
  const client = getStore();
  const expiresBefore = new Date().toISOString();
  const pageSize = 1000;
  let purged = 0;

  for (;;) {
    const { data, error } = await client
      .from("moon_incident_outcomes")
      .delete()
      .lt("expires_at", expiresBefore)
      .select("id")
      .range(0, pageSize - 1);
    if (error) {
      throw new Error(`purgeExpiredIncidentOutcomes failed: ${error.message}`);
    }
    const batch = data ?? [];
    purged += batch.length;
    if (batch.length < pageSize) break;
  }

  return purged;
}

/** Purge expired case-note rows — hitch onto weekly decision self-report job. */
export async function purgeExpiredCaseNotes(): Promise<number> {
  const client = getStore();
  const expiresBefore = new Date().toISOString();
  const pageSize = 1000;
  let purged = 0;

  for (;;) {
    const { data, error } = await client
      .from("moon_case_notes")
      .delete()
      .lt("expires_at", expiresBefore)
      .select("id")
      .range(0, pageSize - 1);
    if (error) {
      throw new Error(`purgeExpiredCaseNotes failed: ${error.message}`);
    }
    const batch = data ?? [];
    purged += batch.length;
    if (batch.length < pageSize) break;
  }

  return purged;
}

function normalizeSignatureSegment(value: string, maxLen = 48): string {
  const sanitized = sanitizeForPrompt(value.trim().toLowerCase())
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return sanitized.slice(0, maxLen) || "_";
}

/**
 * Structured incident signature for exact case-note lookup.
 * Format: incident:{domain}:{failureClass}:{scope}
 * Example: incident:checkout:webhook_timeout:production
 */
export function buildIncidentSignatureKey(input: {
  domain: string;
  failureClass: string;
  scope?: string | null;
}): string {
  const domain = normalizeSignatureSegment(input.domain || "unknown", 48);
  const failureClass = normalizeSignatureSegment(
    input.failureClass || "unknown",
    48,
  );
  const scope = normalizeSignatureSegment(input.scope || "_", 32);
  const key = `incident:${domain}:${failureClass}:${scope}`;
  return key.slice(0, MAX_CASE_NOTE_SIGNATURE_CHARS);
}

export interface CaseNoteSignatureInput {
  kind: "incident";
  domain: string;
  failure_class: string;
  scope?: string;
}

const SIGNATURE_SEGMENT_UNSET = "_";

function isGarbageSignatureSegment(raw: string | undefined | null): boolean {
  if (!isNonEmptyString(raw)) return false;
  return normalizeSignatureSegment(raw) === SIGNATURE_SEGMENT_UNSET;
}

export function buildCaseNoteSignatureKey(
  input: CaseNoteSignatureInput,
): { ok: true; signatureKey: string } | { ok: false; error: string } {
  if (
    !isNonEmptyString(input.domain) ||
    !isNonEmptyString(input.failure_class)
  ) {
    return {
      ok: false,
      error: "incident signature needs domain and failure_class",
    };
  }
  if (isGarbageSignatureSegment(input.domain)) {
    return {
      ok: false,
      error: "incident signature domain must be a recognizable value",
    };
  }
  if (isGarbageSignatureSegment(input.failure_class)) {
    return {
      ok: false,
      error: "incident signature failure_class must be a recognizable value",
    };
  }
  if (isGarbageSignatureSegment(input.scope)) {
    return {
      ok: false,
      error: "incident signature scope must be a recognizable value",
    };
  }
  return {
    ok: true,
    signatureKey: buildIncidentSignatureKey({
      domain: input.domain,
      failureClass: input.failure_class,
      scope: input.scope,
    }),
  };
}

function sanitizeCaseNoteText(
  text: string | undefined,
  max: number,
): string | null {
  if (!isNonEmptyString(text)) return null;
  const sanitized = sanitizeForPrompt(text.trim());
  if (!sanitized) return null;
  return truncate(sanitized, max);
}

function isRetrievableTell(tell: string | null | undefined): tell is string {
  if (!isNonEmptyString(tell)) return false;
  const normalized = tell.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "none identified";
}

export interface CaseNoteAttempt {
  kind: string;
  summary: string | null;
  recorded_at: string;
}

function sanitizeCaseNoteAttempts(raw: unknown): CaseNoteAttempt[] {
  if (!Array.isArray(raw)) return [];
  const out: CaseNoteAttempt[] = [];
  for (const entry of raw.slice(0, MAX_CASE_NOTE_ATTEMPTS)) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const kind = sanitizeOutcomeKind(String(row.kind ?? ""));
    if (!kind) continue;
    out.push({
      kind,
      summary: sanitizeOutcomeSummary(
        typeof row.summary === "string" ? row.summary : undefined,
      ),
      recorded_at:
        typeof row.recorded_at === "string" && row.recorded_at.trim()
          ? row.recorded_at.trim()
          : new Date().toISOString(),
    });
  }
  return out;
}

/** Chat tool attempts: freeform strings or { summary } → support_debug_attempt rows. */
export function sanitizeToolCaseNoteAttempts(raw: unknown): CaseNoteAttempt[] {
  if (!Array.isArray(raw)) return [];
  const out: CaseNoteAttempt[] = [];
  const now = new Date().toISOString();
  for (const entry of raw.slice(0, MAX_CASE_NOTE_ATTEMPTS)) {
    if (typeof entry === "string") {
      const summary = sanitizeOutcomeSummary(entry);
      if (!summary) continue;
      out.push({ kind: "support_debug_attempt", summary, recorded_at: now });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const kind = sanitizeOutcomeKind(
      String(row.kind ?? "support_debug_attempt"),
    );
    if (!kind) continue;
    const summary = sanitizeOutcomeSummary(
      typeof row.summary === "string" ? row.summary : undefined,
    );
    if (!summary && kind === "support_debug_attempt") continue;
    out.push({
      kind,
      summary,
      recorded_at:
        typeof row.recorded_at === "string" && row.recorded_at.trim()
          ? row.recorded_at.trim()
          : now,
    });
  }
  return out;
}

export function assembleAttemptsFromOutcomes(
  outcomes: IncidentOutcome[],
): CaseNoteAttempt[] {
  return outcomes.slice(0, MAX_CASE_NOTE_ATTEMPTS).map((row) => ({
    kind: row.kind,
    summary: row.summary,
    recorded_at: row.recorded_at,
  }));
}

function caseNoteExpiresAt(status: CaseNoteStatus): string {
  const ttl =
    status === "confirmed"
      ? CASE_NOTE_CONFIRMED_TTL_MS
      : CASE_NOTE_DRAFT_TTL_MS;
  return new Date(Date.now() + ttl).toISOString();
}

export interface RetrievableCaseNote {
  id: string;
  signatureKey: string;
  tell: string;
  situation: string | null;
  resolution: string | null;
}

interface CaseNoteRow {
  id: string;
  signature_key: string;
  user_id: string;
  source_entity_id: string | null;
  situation: string | null;
  attempts: unknown;
  resolution: string | null;
  tell: string | null;
  status: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  retrieved_n: number;
  helpful_n: number;
  consecutive_misses: number;
  retired_at: string | null;
  expires_at: string;
}

function mapCaseNoteRow(row: Record<string, unknown>): CaseNoteRow {
  return {
    id: row.id as string,
    signature_key: row.signature_key as string,
    user_id: row.user_id as string,
    source_entity_id: (row.source_entity_id as string | null) ?? null,
    situation: (row.situation as string | null) ?? null,
    attempts: row.attempts ?? [],
    resolution: (row.resolution as string | null) ?? null,
    tell: (row.tell as string | null) ?? null,
    status: row.status as string,
    confirmed_by: (row.confirmed_by as string | null) ?? null,
    confirmed_at: (row.confirmed_at as string | null) ?? null,
    retrieved_n: Number(row.retrieved_n ?? 0),
    helpful_n: Number(row.helpful_n ?? 0),
    consecutive_misses: Number(row.consecutive_misses ?? 0),
    retired_at: (row.retired_at as string | null) ?? null,
    expires_at: row.expires_at as string,
  };
}

async function getActiveCaseNoteBySignature(
  signatureKey: string,
): Promise<CaseNoteRow | null> {
  const { data, error } = await getStore()
    .from("moon_case_notes")
    .select(
      "id, signature_key, user_id, source_entity_id, situation, attempts, resolution, tell, status, confirmed_by, confirmed_at, retrieved_n, helpful_n, consecutive_misses, retired_at, expires_at",
    )
    .eq("signature_key", signatureKey)
    .in("status", ["draft", "confirmed"])
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();

  if (error) {
    console.warn(
      "[memory] getActiveCaseNoteBySignature failed:",
      error.message,
    );
    return null;
  }
  return data ? mapCaseNoteRow(data as Record<string, unknown>) : null;
}

export async function getCaseNoteById(
  noteId: string,
): Promise<CaseNoteRow | null> {
  if (!isNonEmptyString(noteId)) return null;
  const { data, error } = await getStore()
    .from("moon_case_notes")
    .select(
      "id, signature_key, user_id, source_entity_id, situation, attempts, resolution, tell, status, confirmed_by, confirmed_at, retrieved_n, helpful_n, consecutive_misses, retired_at, expires_at",
    )
    .eq("id", noteId)
    .maybeSingle();
  if (error) {
    console.warn("[memory] getCaseNoteById failed:", error.message);
    return null;
  }
  return data ? mapCaseNoteRow(data as Record<string, unknown>) : null;
}

export type DraftCaseNoteResult =
  | { ok: true; noteId: string; refreshed?: boolean }
  | { ok: false; reason: string };

/**
 * Draft a case note. Respects global active cap per signature_key.
 * Refreshes an existing draft only when owned by the same user (ifExists=refresh);
 * never overwrites confirmed. sourceEntityId optional for incident notes with no entity.
 */
export async function draftCaseNote(input: {
  userId: string;
  sourceEntityId?: string | null;
  signatureKey: string;
  situation?: string;
  attempts?: CaseNoteAttempt[] | unknown[];
  resolution?: string;
  tell?: string;
  /** return: keep active draft|confirmed; refresh: update owned draft. */
  ifExists?: "return" | "refresh";
}): Promise<DraftCaseNoteResult> {
  try {
    if (!isNonEmptyString(input.userId)) {
      return { ok: false, reason: "userId required" };
    }
    const ifExists = input.ifExists ?? "refresh";
    let entityId: string | null = null;
    if (isNonEmptyString(input.sourceEntityId)) {
      entityId = input.sourceEntityId.trim().toLowerCase();
      if (!ORDER_UUID_ONLY_RE.test(entityId)) {
        return { ok: false, reason: "invalid sourceEntityId" };
      }
    }
    const signatureKey = sanitizeCaseNoteText(
      input.signatureKey,
      MAX_CASE_NOTE_SIGNATURE_CHARS,
    );
    if (!signatureKey) {
      return { ok: false, reason: "invalid signatureKey" };
    }

    const existing = await getActiveCaseNoteBySignature(signatureKey);
    if (existing) {
      if (ifExists === "return") {
        return {
          ok: false,
          reason: `active ${existing.status} note already exists (id: ${existing.id}, signature: ${signatureKey}); nothing new stored`,
        };
      }
      if (existing.status === "confirmed") {
        return { ok: false, reason: "confirmed note exists" };
      }
      if (existing.user_id !== input.userId) {
        return { ok: false, reason: "draft owned by another user" };
      }
    }

    if (entityId) {
      const bundle = await getIncidentBundle(entityId, input.userId);
      if (!bundle) {
        return { ok: false, reason: "bundle not owned" };
      }
    }

    const attempts =
      input.attempts !== undefined
        ? sanitizeCaseNoteAttempts(input.attempts)
        : entityId
          ? assembleAttemptsFromOutcomes(
              await listIncidentOutcomes(entityId, input.userId),
            )
          : [];

    const rowPayload = {
      signature_key: signatureKey,
      user_id: input.userId,
      source_entity_id: entityId,
      situation: sanitizeCaseNoteText(
        input.situation,
        MAX_CASE_NOTE_TEXT_CHARS,
      ),
      attempts,
      resolution: sanitizeCaseNoteText(
        input.resolution,
        MAX_CASE_NOTE_TEXT_CHARS,
      ),
      tell: sanitizeCaseNoteText(input.tell, MAX_CASE_NOTE_TELL_CHARS),
      status: "draft" as const,
      updated_at: new Date().toISOString(),
      expires_at: caseNoteExpiresAt("draft"),
    };

    if (existing) {
      const client = getStore();
      const { data, error } = await client
        .from("moon_case_notes")
        .update(rowPayload)
        .eq("id", existing.id)
        .eq("user_id", input.userId)
        .eq("status", "draft")
        .select("id");

      if (error || !(data ?? []).length) {
        console.warn("[memory] draftCaseNote refresh failed:", error?.message);
        return { ok: false, reason: "refresh failed" };
      }
      return { ok: true, noteId: existing.id, refreshed: true };
    }

    const client = getStore();
    const { data, error } = await client
      .from("moon_case_notes")
      .insert(rowPayload)
      .select("id")
      .single();

    if (error || !data?.id) {
      console.warn("[memory] draftCaseNote insert failed:", error?.message);
      return { ok: false, reason: "insert failed" };
    }
    return { ok: true, noteId: data.id as string };
  } catch (err) {
    console.warn("[memory] draftCaseNote unexpected:", (err as Error).message);
    return { ok: false, reason: "unexpected error" };
  }
}

export type ConfirmCaseNoteResult =
  | { ok: true; noteId: string }
  | { ok: false; reason: string };

export async function confirmCaseNote(input: {
  noteId: string;
  confirmerUserId: string;
}): Promise<ConfirmCaseNoteResult> {
  try {
    if (
      !isNonEmptyString(input.noteId) ||
      !isNonEmptyString(input.confirmerUserId)
    ) {
      return { ok: false, reason: "noteId and confirmerUserId required" };
    }

    const note = await getCaseNoteById(input.noteId);
    if (!note || note.status !== "draft") {
      return { ok: false, reason: CASE_NOTE_REASON_DRAFT_NOT_FOUND };
    }

    const now = new Date().toISOString();
    const { data, error } = await getStore()
      .from("moon_case_notes")
      .update({
        status: "confirmed",
        confirmed_by: input.confirmerUserId,
        confirmed_at: now,
        updated_at: now,
        expires_at: caseNoteExpiresAt("confirmed"),
        consecutive_misses: 0,
      })
      .eq("id", input.noteId)
      .eq("status", "draft")
      .select("id");

    if (error) {
      console.warn("[memory] confirmCaseNote failed:", error.message);
      return { ok: false, reason: "confirm failed" };
    }
    if (!(data ?? []).length) {
      console.warn(
        "[memory] confirmCaseNote zero-row update (already done or missing)",
        { noteId: input.noteId },
      );
      return { ok: false, reason: CASE_NOTE_REASON_DRAFT_NOT_FOUND };
    }
    return { ok: true, noteId: input.noteId };
  } catch (err) {
    console.warn(
      "[memory] confirmCaseNote unexpected:",
      (err as Error).message,
    );
    return { ok: false, reason: "unexpected error" };
  }
}

export async function dismissCaseNote(input: {
  noteId: string;
  actorUserId: string;
}): Promise<ConfirmCaseNoteResult> {
  try {
    if (
      !isNonEmptyString(input.noteId) ||
      !isNonEmptyString(input.actorUserId)
    ) {
      return { ok: false, reason: "noteId and actorUserId required" };
    }

    const note = await getCaseNoteById(input.noteId);
    if (!note || note.status !== "draft") {
      return { ok: false, reason: CASE_NOTE_REASON_DRAFT_NOT_FOUND };
    }

    const now = new Date().toISOString();
    const { data, error } = await getStore()
      .from("moon_case_notes")
      .update({
        status: "retired",
        retired_at: now,
        updated_at: now,
      })
      .eq("id", input.noteId)
      .eq("status", "draft")
      .select("id");

    if (error) {
      console.warn("[memory] dismissCaseNote failed:", error.message);
      return { ok: false, reason: "dismiss failed" };
    }
    if (!(data ?? []).length) {
      console.warn(
        "[memory] dismissCaseNote zero-row update (already done or missing)",
        { noteId: input.noteId },
      );
      return { ok: false, reason: CASE_NOTE_REASON_DRAFT_NOT_FOUND };
    }
    return { ok: true, noteId: input.noteId };
  } catch (err) {
    console.warn(
      "[memory] dismissCaseNote unexpected:",
      (err as Error).message,
    );
    return { ok: false, reason: "unexpected error" };
  }
}

/** Confirmed notes with non-blank tell only — unconfirmed drafts never retrieved. */
export async function getRetrievableCaseNote(
  signatureKey: string,
): Promise<RetrievableCaseNote | null> {
  if (!isNonEmptyString(signatureKey)) return null;
  const normalized = signatureKey.slice(0, MAX_CASE_NOTE_SIGNATURE_CHARS);

  const { data, error } = await getStore()
    .from("moon_case_notes")
    .select(
      "id, signature_key, situation, resolution, tell, status, retired_at, expires_at",
    )
    .eq("signature_key", normalized)
    .eq("status", "confirmed")
    .is("retired_at", null)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();

  if (error) {
    console.warn("[memory] getRetrievableCaseNote failed:", error.message);
    return null;
  }
  if (!data) return null;

  const tell = sanitizeCaseNoteText(
    data.tell as string | undefined,
    MAX_CASE_NOTE_TELL_CHARS,
  );
  if (!isRetrievableTell(tell)) return null;

  return {
    id: data.id as string,
    signatureKey: data.signature_key as string,
    tell,
    situation: sanitizeCaseNoteText(
      data.situation as string | undefined,
      MAX_CASE_NOTE_TEXT_CHARS,
    ),
    resolution: sanitizeCaseNoteText(
      data.resolution as string | undefined,
      MAX_CASE_NOTE_TEXT_CHARS,
    ),
  };
}

export async function recordCaseNoteRetrieval(
  noteId: string,
): Promise<boolean> {
  if (!isNonEmptyString(noteId)) return false;

  const { data, error } = await getStore().rpc(
    "moon_case_note_record_retrieval",
    { p_note_id: noteId },
  );

  if (error) {
    console.warn("[memory] recordCaseNoteRetrieval failed:", error.message);
    return false;
  }
  return data === true;
}

export async function resetCaseNoteConsecutiveMisses(
  noteId: string,
): Promise<boolean> {
  if (!isNonEmptyString(noteId)) return false;

  const { data, error } = await getStore().rpc("moon_case_note_reset_misses", {
    p_note_id: noteId,
  });

  if (error) {
    console.warn(
      "[memory] resetCaseNoteConsecutiveMisses failed:",
      error.message,
    );
    return false;
  }
  return data === true;
}

export async function bumpCaseNoteConsecutiveMisses(
  noteId: string,
): Promise<number | null> {
  if (!isNonEmptyString(noteId)) return null;

  const { data, error } = await getStore().rpc("moon_case_note_bump_misses", {
    p_note_id: noteId,
  });

  if (error) {
    console.warn(
      "[memory] bumpCaseNoteConsecutiveMisses failed:",
      error.message,
    );
    return null;
  }
  if (typeof data !== "number") return null;
  return data;
}

export async function retireCaseNoteOnMisses(input: {
  noteId: string;
  threshold?: number;
}): Promise<boolean> {
  const threshold = input.threshold ?? CASE_NOTE_AUTO_RETIRE_MISSES;
  const note = await getCaseNoteById(input.noteId);
  if (!note || note.status !== "confirmed" || note.retired_at) return false;
  if (note.consecutive_misses < threshold) return false;

  const now = new Date().toISOString();
  const { data, error } = await getStore()
    .from("moon_case_notes")
    .update({
      status: "retired",
      retired_at: now,
      updated_at: now,
    })
    .eq("id", input.noteId)
    .eq("status", "confirmed")
    .is("retired_at", null)
    .select("id, source_entity_id, user_id");

  if (error || !(data ?? []).length) {
    console.warn("[memory] retireCaseNoteOnMisses failed:", error?.message);
    return false;
  }
  return true;
}

export async function isCaseNoteBundleOwner(
  note: Pick<CaseNoteRow, "source_entity_id" | "user_id">,
  moonUserId: string,
): Promise<boolean> {
  if (note.user_id === moonUserId) return true;
  if (!note.source_entity_id) return false;
  const owner = await resolveIncidentBundleOwner(note.source_entity_id);
  return owner?.userId === moonUserId;
}

export const CASE_NOTE_REASON_DRAFT_NOT_FOUND = "draft not found";

/** A draft can be confirmed or dismissed by its owner or by an admin. */
export async function canActOnCaseNoteDraft(input: {
  noteId: string;
  userId: string;
  isAdmin?: boolean;
}): Promise<
  { allowed: true; note: CaseNoteRow } | { allowed: false; reason: string }
> {
  const note = await getCaseNoteById(input.noteId);
  if (!note || note.status !== "draft") {
    return { allowed: false, reason: CASE_NOTE_REASON_DRAFT_NOT_FOUND };
  }
  if (input.isAdmin || (await isCaseNoteBundleOwner(note, input.userId))) {
    return { allowed: true, note };
  }
  return { allowed: false, reason: "not authorized" };
}

/** Resolve owned bundle by chat session id (for sandbox session breadcrumbs). */
export async function resolveIncidentBundleByChatSession(
  userId: string,
  chatSessionId: string,
): Promise<{ entityId: string } | null> {
  if (!isNonEmptyString(userId) || !isSessionUuid(chatSessionId)) return null;

  const now = new Date().toISOString();
  const { data, error } = await getStore()
    .from("moon_incident_bundles")
    .select("entity_id")
    .eq("user_id", userId)
    .contains("chat_session_ids", [chatSessionId])
    .gt("expires_at", now)
    .order("updated_at", { ascending: false })
    .limit(1);

  if (error) {
    console.warn(
      "[memory] resolveIncidentBundleByChatSession failed:",
      error.message,
    );
    return null;
  }

  const entityId = data?.[0]?.entity_id as string | undefined;
  return entityId ? { entityId } : null;
}

/** Resolve bundle owner for system writers (e.g. a background job). */
export async function resolveIncidentBundleOwner(
  entityId: string,
): Promise<{ entityId: string; userId: string } | null> {
  const normalized = entityId.trim().toLowerCase();
  if (!ORDER_UUID_ONLY_RE.test(normalized)) return null;

  const { data, error } = await getStore()
    .from("moon_incident_bundles")
    .select("entity_id, user_id")
    .eq("entity_id", normalized)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();

  if (error) {
    console.warn("[memory] resolveIncidentBundleOwner failed:", error.message);
    return null;
  }
  if (!data?.user_id) return null;
  return { entityId: data.entity_id as string, userId: data.user_id as string };
}

async function getIncidentBundle(
  entityId: string,
  userId: string,
): Promise<IncidentBundle | null> {
  const { data, error } = await getStore()
    .from("moon_incident_bundles")
    .select("entity_id, incident_id, chat_session_ids, metadata")
    .eq("entity_id", entityId.toLowerCase())
    .eq("user_id", userId)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  if (error) {
    console.warn("[memory] getIncidentBundle failed:", error.message);
    return null;
  }
  if (!data) return null;
  return {
    ...data,
    chat_session_ids: data.chat_session_ids ?? [],
  } as IncidentBundle;
}

/** Probe up to MAX_ORDER_CANDIDATES UUIDs; last matching candidate wins. */
async function resolveIncidentBundle(
  query: string,
  userId: string,
): Promise<{ entityId: string | null; bundle: IncidentBundle | null }> {
  const entityIds = detectEntityIds(query).slice(-MAX_ORDER_CANDIDATES);
  if (entityIds.length === 0) return { entityId: null, bundle: null };

  const bundles = await Promise.all(
    entityIds.map((id) => getIncidentBundle(id, userId)),
  );
  for (let i = bundles.length - 1; i >= 0; i--) {
    if (bundles[i]) return { entityId: entityIds[i], bundle: bundles[i] };
  }
  return { entityId: entityIds[entityIds.length - 1], bundle: null };
}

function shouldInheritPointers(
  existing: IncidentBundleRow | null,
  callerId: string,
): boolean {
  if (!existing) return false;
  if (existing.user_id === null) return false;
  return existing.user_id === callerId;
}

function buildIncidentPayload(
  entityId: string,
  userId: string,
  existing: IncidentBundleRow | null,
  input: {
    sessionId?: string;
    metadata?: Record<string, unknown>;
  },
  inherit: boolean,
) {
  const chatSessionIds = mergeSessionIds(
    inherit && existing ? existing.chat_session_ids : [],
    input.sessionId,
  );

  const metadata = capMetadata({
    ...(inherit && existing ? existing.metadata : {}),
    ...(input.metadata ?? {}),
  });

  return {
    entity_id: entityId,
    user_id: userId,
    chat_session_ids: chatSessionIds,
    expires_at: incidentExpiresAt(),
    metadata,
  };
}

function hasIncidentInputChanges(
  existing: IncidentBundle,
  input: {
    sessionId?: string;
    metadata?: Record<string, unknown>;
  },
): boolean {
  if (
    isNonEmptyString(input.sessionId) &&
    !sessionAlreadyLinked(existing.chat_session_ids, input.sessionId)
  ) {
    return true;
  }
  if (input.metadata && Object.keys(input.metadata).length > 0) return true;
  return false;
}

/** Persist a small explicit user preference or note. */
export async function writeDurableFact(input: {
  userId: string;
  category: string;
  content: string;
  sourceChannel?: string;
  sourceRef?: string;
}): Promise<WriteDurableFactResult> {
  if (!isNonEmptyString(input.userId)) {
    console.warn("[memory] writeDurableFact: userId required");
    return { ok: false, error: "userId required" };
  }

  const category = truncate(input.category, MAX_CATEGORY_CHARS);
  const content = truncate(input.content, MAX_FACT_CHARS);
  if (!content) {
    console.warn("[memory] writeDurableFact: empty content after sanitize");
    return { ok: false, error: "content is empty after sanitization" };
  }

  const normalizedCategory = category || "preference";
  const client = getStore();

  const duplicate = await findActiveDuplicateId(
    client,
    input.userId,
    normalizedCategory,
    content,
  );
  if (duplicate.status === "error") {
    return { ok: false, error: "could not verify existing facts" };
  }
  if (duplicate.status === "found") return { ok: true, id: duplicate.id };

  const activeCount = await countActiveFacts(client, input.userId);
  if (activeCount === null) {
    return { ok: false, error: "could not verify existing facts" };
  }

  const evictedBeforeInsert = await evictOldestActiveFacts(
    client,
    input.userId,
    Math.max(0, activeCount - MAX_ACTIVE_DURABLE_FACTS + 1),
  );

  const row = {
    user_id: input.userId,
    category: normalizedCategory,
    content,
    ...(isNonEmptyString(input.sourceChannel)
      ? { source_channel: truncate(input.sourceChannel, 40) }
      : {}),
    ...(isNonEmptyString(input.sourceRef)
      ? { source_ref: truncate(input.sourceRef, 120) }
      : {}),
  };

  const { data, error } = await client
    .from("moon_durable_facts")
    .insert(row)
    .select("id")
    .single();

  if (error) {
    console.warn("[memory] writeDurableFact failed:", error.message);
    return { ok: false, error: "failed to save fact" };
  }

  const evictedAfterInsert = await trimActiveFactsToCap(client, input.userId);
  const evicted = [...evictedBeforeInsert, ...evictedAfterInsert];

  track(input.userId, Events.MEMORY_FACT_WRITTEN, {
    category: row.category,
    evicted_count: evicted.length,
  });
  return {
    ok: true,
    id: (data as { id: string }).id,
    ...(evicted.length ? { evicted } : {}),
  };
}

/** Soft-delete a durable fact scoped to the owning user. */
export async function forgetFact(input: {
  userId: string;
  factId: string;
}): Promise<boolean> {
  if (!isNonEmptyString(input.userId) || !isNonEmptyString(input.factId)) {
    console.warn("[memory] forgetFact: userId and factId required");
    return false;
  }

  const { data, error } = await getStore()
    .from("moon_durable_facts")
    .update({ forgotten_at: new Date().toISOString() })
    .eq("id", input.factId)
    .eq("user_id", input.userId)
    .is("forgotten_at", null)
    .select("id");

  if (error) {
    console.warn("[memory] forgetFact failed:", error.message);
    return false;
  }

  const forgotten = (data ?? []).length > 0;
  if (forgotten) {
    track(input.userId, Events.MEMORY_FACT_FORGOTTEN, {
      fact_id: input.factId,
    });
  }
  return forgotten;
}

/** Re-activate a soft-deleted fact scoped to the owning user. */
export async function restoreFact(input: {
  userId: string;
  factId: string;
}): Promise<RestoreDurableFactResult> {
  if (!isNonEmptyString(input.userId) || !isNonEmptyString(input.factId)) {
    console.warn("[memory] restoreFact: userId and factId required");
    return { ok: false, error: "userId and factId required" };
  }

  const client = getStore();

  const { data: row, error: readError } = await client
    .from("moon_durable_facts")
    .select("id, category, content, forgotten_at")
    .eq("id", input.factId)
    .eq("user_id", input.userId)
    .maybeSingle();

  if (readError) {
    console.warn("[memory] restoreFact read failed:", readError.message);
    return { ok: false, error: "could not verify fact" };
  }
  if (!row) {
    return { ok: false, error: "fact not found or not owned by you" };
  }
  if (!row.forgotten_at) {
    return { ok: false, error: "fact is already active" };
  }

  const activeCount = await countActiveFacts(client, input.userId);
  if (activeCount === null) {
    return { ok: false, error: "could not verify existing facts" };
  }

  const evictedBeforeRestore = await evictOldestActiveFacts(
    client,
    input.userId,
    Math.max(0, activeCount - MAX_ACTIVE_DURABLE_FACTS + 1),
  );

  const { data, error } = await client
    .from("moon_durable_facts")
    .update({ forgotten_at: null })
    .eq("id", input.factId)
    .eq("user_id", input.userId)
    .not("forgotten_at", "is", null)
    .select("id, category, content");

  if (error) {
    console.warn("[memory] restoreFact update failed:", error.message);
    return { ok: false, error: "failed to restore fact" };
  }
  if ((data ?? []).length === 0) {
    return {
      ok: false,
      error: "fact not found, not forgotten, or not owned by you",
    };
  }

  const evictedAfterRestore = await trimActiveFactsToCap(client, input.userId);
  const evicted = [...evictedBeforeRestore, ...evictedAfterRestore];
  const restored = data[0] as ListedDurableFact;

  track(input.userId, Events.MEMORY_FACT_RESTORED, {
    fact_id: restored.id,
    evicted_count: evicted.length,
  });

  return {
    ok: true,
    id: restored.id,
    category: restored.category,
    content: restored.content,
    ...(evicted.length ? { evicted } : {}),
  };
}

export type MemoryToolOutputEvent = ChatStreamToolOutput;

export interface MemoryToolOptions {
  sessionId?: string;
  sourceChannel?: string;
  /** Stream tool results to chat UI (same shape as sandbox tool_output). */
  onOutput?: (event: MemoryToolOutputEvent) => void;
}

async function runMemoryTool(
  toolName: string,
  command: string,
  onOutput: MemoryToolOptions["onOutput"],
  execute: () => Promise<string>,
): Promise<string> {
  const runId = randomUUID();
  onOutput?.({ runId, tool: toolName, command });
  try {
    const result = await execute();
    const failed = result.startsWith("✗");
    onOutput?.({ runId, tool: toolName, text: result });
    onOutput?.({
      runId,
      tool: toolName,
      done: true,
      exitCode: failed ? 1 : 0,
      ...(failed ? { error: result.replace(/^✗\s*/, "") } : {}),
    });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const result = `✗ ${message}`;
    onOutput?.({ runId, tool: toolName, text: result, error: message });
    onOutput?.({
      runId,
      tool: toolName,
      done: true,
      exitCode: 1,
      error: message,
    });
    return result;
  }
}

function formatEvictedFacts(facts: EvictedDurableFact[]): string {
  return facts
    .map(
      (f) =>
        `[${truncate(f.category, MAX_CATEGORY_CHARS)}] ${truncate(f.content, MAX_FACT_CHARS)} (id: ${f.id})`,
    )
    .join("; ");
}

function formatRememberResult(result: WriteDurableFactResult): string {
  if (!result.ok) return `✗ ${result.error}`;
  let msg = `✓ Remembered (id: ${result.id})`;
  if (result.evicted?.length) {
    msg += `; evicted oldest: ${formatEvictedFacts(result.evicted)}`;
  }
  return msg;
}

function formatRestoreResult(result: RestoreDurableFactResult): string {
  if (!result.ok) return `✗ ${result.error}`;
  let msg = `✓ Restored [${truncate(result.category, MAX_CATEGORY_CHARS)}] ${truncate(result.content, MAX_FACT_CHARS)} (id: ${result.id})`;
  if (result.evicted?.length) {
    msg += `; evicted oldest: ${formatEvictedFacts(result.evicted)}`;
  }
  return msg;
}

function formatListedFacts(facts: ListedDurableFact[]): string {
  if (facts.length === 0) return "No saved facts.";
  return facts
    .map((f) => {
      const forgottenTag = f.forgotten ? " (forgotten)" : "";
      return `- ${f.id} [${f.category}] ${f.content}${forgottenTag}`;
    })
    .join("\n");
}

function caseNoteSignatureFromToolArgs(args: {
  domain?: string;
  failure_class?: string;
  scope?: string;
}): CaseNoteSignatureInput | null {
  if (isNonEmptyString(args.domain) && isNonEmptyString(args.failure_class)) {
    return {
      kind: "incident",
      domain: args.domain,
      failure_class: args.failure_class,
      scope: args.scope,
    };
  }
  return null;
}

function refineCaseNoteSignatureSchema(
  data: { domain?: string; failure_class?: string },
  ctx: z.RefinementCtx,
): void {
  if (!isNonEmptyString(data.domain) || !isNonEmptyString(data.failure_class)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Need an incident signature: domain and failure_class",
    });
  }
}

const caseNoteSignatureToolFields = {
  domain: z
    .string()
    .optional()
    .describe("Incident signature: product/domain (e.g. checkout, billing)"),
  failure_class: z
    .string()
    .optional()
    .describe("Incident signature: failure class"),
  scope: z
    .string()
    .optional()
    .describe("Incident signature: scope (environment, region, etc.)"),
};

async function executeCaseNoteDraftTool(input: {
  userId: string;
  entityId?: string;
  signature: CaseNoteSignatureInput;
  situation: string;
  attempts?: unknown[];
  resolution: string;
  tell?: string;
}): Promise<string> {
  const signature = buildCaseNoteSignatureKey(input.signature);
  if (!signature.ok) {
    return `✗ ${signature.error}`;
  }

  const sanitizedSituation = sanitizeCaseNoteText(
    input.situation,
    MAX_CASE_NOTE_TEXT_CHARS,
  );
  const sanitizedResolution = sanitizeCaseNoteText(
    input.resolution,
    MAX_CASE_NOTE_TEXT_CHARS,
  );
  const sanitizedTell = sanitizeCaseNoteText(
    input.tell,
    MAX_CASE_NOTE_TELL_CHARS,
  );

  const draftInput: {
    userId: string;
    sourceEntityId?: string;
    signatureKey: string;
    situation: string;
    attempts?: CaseNoteAttempt[];
    resolution: string;
    tell?: string;
    ifExists: "return";
  } = {
    userId: input.userId,
    sourceEntityId: input.entityId,
    signatureKey: signature.signatureKey,
    situation: input.situation,
    resolution: input.resolution,
    tell: input.tell,
    ifExists: "return",
  };
  if (input.attempts !== undefined) {
    draftInput.attempts = sanitizeToolCaseNoteAttempts(input.attempts);
  }

  const drafted = await draftCaseNote(draftInput);
  if (!drafted.ok) {
    if (drafted.reason.includes("already exists")) {
      return `⚠ ${drafted.reason}`;
    }
    return `✗ ${drafted.reason}`;
  }

  const postInput = {
    userId: input.userId,
    entityId: input.entityId,
    noteId: drafted.noteId,
    signatureKey: signature.signatureKey,
    situation: sanitizedSituation,
    tell: sanitizedTell,
    resolution: sanitizedResolution,
  };

  const sent = await notify({
    kind: "case_note.draft",
    title: "Case note draft needs review",
    text: [
      `Signature: ${postInput.signatureKey}`,
      `Situation: ${postInput.situation}`,
      `Resolution: ${postInput.resolution}`,
      `Tell: ${postInput.tell || "none identified"}`,
      `Confirm: POST /api/case-notes/${postInput.noteId}/confirm`,
      `Dismiss: POST /api/case-notes/${postInput.noteId}/dismiss`,
    ].join("\n"),
    userId: postInput.userId,
    data: postInput,
  });

  let msg = `✓ Case note draft created id=${drafted.noteId} signature=${signature.signatureKey}`;
  msg += sent.delivered
    ? "; reviewers notified. It is used only after a person confirms it"
    : `; reviewers not notified (${sent.reason}). Confirm with POST /api/case-notes/${drafted.noteId}/confirm`;
  return msg;
}

async function executeCaseNoteLookupTool(
  signature: CaseNoteSignatureInput,
): Promise<string> {
  const built = buildCaseNoteSignatureKey(signature);
  if (!built.ok) {
    return `✗ ${built.error}`;
  }

  const note = await getRetrievableCaseNote(built.signatureKey);
  if (!note) {
    return `No confirmed case note for signature ${built.signatureKey}`;
  }

  await recordCaseNoteRetrieval(note.id);
  const parts = [
    `✓ Confirmed case note (id: ${note.id})`,
    `signature: ${note.signatureKey}`,
    `tell: ${note.tell}`,
    note.situation ? `situation: ${note.situation}` : null,
    note.resolution ? `resolution: ${note.resolution}` : null,
  ].filter(Boolean);
  return parts.join("; ");
}

/** Explicit remember/list/forget tools for authenticated web support chat. */
export function createMemoryTools(
  userId: string,
  options: MemoryToolOptions = {},
) {
  const { sessionId, sourceChannel, onOutput } = options;

  return {
    memory_remember: tool({
      description:
        "Save an explicit user preference or note to durable cross-channel memory. Only call when the user asks to remember something — never infer facts from conversation.",
      inputSchema: z.object({
        content: z
          .string()
          .min(1)
          .describe("Concise fact to remember (max 200 chars after sanitize)"),
        category: z
          .string()
          .optional()
          .describe(
            "Short label, e.g. preference, timezone, communication (default: preference)",
          ),
      }),
      execute: async ({ content, category }) =>
        runMemoryTool(
          "memory_remember",
          `remember: ${content}`,
          onOutput,
          async () => {
            const result = await writeDurableFact({
              userId,
              category: category ?? "preference",
              content,
              sourceChannel,
              sourceRef: sessionId,
            });
            return formatRememberResult(result);
          },
        ),
    }),

    memory_list: tool({
      description:
        "List the user's durable facts (id, category, content). Set include_forgotten to show soft-deleted facts for memory_restore. Use memory_forget to remove; ids also appear in remember eviction messages.",
      inputSchema: z.object({
        include_forgotten: z
          .boolean()
          .optional()
          .describe(
            "Include forgotten facts (marked forgotten) so the user can restore by id",
          ),
      }),
      execute: async ({ include_forgotten }) =>
        runMemoryTool(
          "memory_list",
          include_forgotten
            ? "list saved facts (including forgotten)"
            : "list saved facts",
          onOutput,
          async () => {
            const facts = await listUserDurableFacts(userId, {
              includeForgotten: include_forgotten,
            });
            return formatListedFacts(facts);
          },
        ),
    }),

    memory_forget: tool({
      description:
        "Remove a saved durable fact by id (from memory_list). Only removes facts owned by this user.",
      inputSchema: z.object({
        fact_id: z.string().uuid().describe("Fact id from memory_list"),
      }),
      execute: async ({ fact_id }) =>
        runMemoryTool(
          "memory_forget",
          `forget: ${fact_id}`,
          onOutput,
          async () => {
            const ok = await forgetFact({ userId, factId: fact_id });
            return ok
              ? "✓ Forgotten"
              : "✗ Fact not found, already forgotten, or not owned by you";
          },
        ),
    }),

    memory_restore: tool({
      description:
        "Undo memory_forget or cap-eviction: re-activate a forgotten fact by id (from memory_list with include_forgotten or an eviction message). Only restores facts owned by this user.",
      inputSchema: z.object({
        fact_id: z
          .string()
          .uuid()
          .describe(
            "Fact id from memory_list (include_forgotten) or eviction text",
          ),
      }),
      execute: async ({ fact_id }) =>
        runMemoryTool(
          "memory_restore",
          `restore: ${fact_id}`,
          onOutput,
          async () =>
            formatRestoreResult(await restoreFact({ userId, factId: fact_id })),
        ),
    }),

    case_note_draft: tool({
      description:
        "Draft a Stage 2 case note (human-gated judgment) from this support debug session. Prefer this over writing an incident report in chat: this tool notifies reviewers itself. Call when the user wants to persist incident judgment for next time — not for explicit prefs (use memory_remember). Draft only; it is used after a person confirms it. entity_id optional.",
      inputSchema: z
        .object({
          entity_id: z
            .string()
            .uuid()
            .optional()
            .describe(
              "UUID of the affected record (order, ticket, account) when the incident concerns one",
            ),
          ...caseNoteSignatureToolFields,
          situation: z
            .string()
            .min(1)
            .describe("What was going on — from conversation context"),
          attempts: z
            .array(
              z.union([
                z.string().min(1),
                z.object({ summary: z.string().min(1) }),
              ]),
            )
            .optional()
            .describe("What was tried before resolution"),
          resolution: z.string().min(1).describe("How it was resolved"),
          tell: z
            .string()
            .optional()
            .describe(
              "What to notice next time; use 'none identified' when unknown",
            ),
        })
        .superRefine(refineCaseNoteSignatureSchema),
      execute: async (args) => {
        const signature = caseNoteSignatureFromToolArgs(args);
        if (!signature) {
          return "✗ invalid signature fields";
        }
        const command = `case note draft: ${args.domain}`;
        return runMemoryTool("case_note_draft", command, onOutput, async () =>
          executeCaseNoteDraftTool({
            userId,
            entityId: args.entity_id,
            signature,
            situation: args.situation,
            attempts: args.attempts,
            resolution: args.resolution,
            tell: args.tell,
          }),
        );
      },
    }),

    case_note_lookup: tool({
      description:
        "Look up a confirmed Stage 2 case note by exact signature. Call before guessing when answering a similar incident class — unconfirmed drafts are never returned.",
      inputSchema: z
        .object(caseNoteSignatureToolFields)
        .superRefine(refineCaseNoteSignatureSchema),
      execute: async (args) => {
        const signature = caseNoteSignatureFromToolArgs(args);
        if (!signature) {
          return "✗ invalid signature fields";
        }
        const command = `case note lookup: ${args.domain}`;
        return runMemoryTool("case_note_lookup", command, onOutput, async () =>
          executeCaseNoteLookupTool(signature),
        );
      },
    }),
  };
}

export type MemoryTools = ReturnType<typeof createMemoryTools>;

/** Memory tools for a user, or empty when unauthenticated. */
export function getMemoryTools(
  userId: string | undefined,
  options: MemoryToolOptions = {},
): Partial<MemoryTools> {
  if (!isNonEmptyString(userId)) return {};
  return createMemoryTools(userId, options);
}

/** Link the session onto an owned bundle already in hand (no re-read). */
async function linkOwnedIncidentBundle(input: {
  userId: string;
  bundle: IncidentBundle;
  sessionId: string;
}): Promise<boolean> {
  if (
    !hasIncidentInputChanges(input.bundle, {
      sessionId: input.sessionId,
    })
  ) {
    return false;
  }

  const entityId = input.bundle.entity_id.toLowerCase();
  const payload = buildIncidentPayload(
    entityId,
    input.userId,
    input.bundle as IncidentBundleRow,
    {
      sessionId: input.sessionId,
    },
    true,
  );
  const now = new Date().toISOString();

  const { data, error } = await getStore()
    .from("moon_incident_bundles")
    .update(payload)
    .eq("entity_id", entityId)
    .eq("user_id", input.userId)
    .gt("expires_at", now)
    .select("entity_id");

  if (error) {
    console.warn("[memory] linkOwnedIncidentBundle failed:", error.message);
    return false;
  }
  if ((data ?? []).length === 0) return false;

  track(
    input.userId,
    Events.MEMORY_INCIDENT_UPSERTED,
    {
      entity_id: entityId,
      session_count: payload.chat_session_ids.length,
      linked_session: true,
    },
    isSessionUuid(input.sessionId) ? input.sessionId : undefined,
  );
  return true;
}

/**
 * Link entity-scoped incident pointers; never copies message text.
 * Creates/reclaims rows only via explicit call (validates the id via the domain pack).
 */
export async function upsertIncidentBundle(input: {
  userId: string;
  entityId: string;
  sessionId?: string;
  metadata?: Record<string, unknown>;
}): Promise<boolean> {
  if (!isNonEmptyString(input.userId)) {
    console.warn("[memory] upsertIncidentBundle: userId required");
    return false;
  }

  const entityId = input.entityId.toLowerCase();
  if (!ORDER_UUID_ONLY_RE.test(entityId)) {
    console.warn("[memory] upsertIncidentBundle: invalid entityId");
    return false;
  }

  const client = getStore();
  const now = new Date().toISOString();

  const { data: active, error: activeError } = await client
    .from("moon_incident_bundles")
    .select("entity_id, user_id, chat_session_ids, metadata, expires_at")
    .eq("entity_id", entityId)
    .gt("expires_at", now)
    .maybeSingle();

  if (activeError) {
    console.warn(
      "[memory] upsertIncidentBundle read failed:",
      activeError.message,
    );
    return false;
  }

  const activeRow = active as IncidentBundleRow | null;

  if (activeRow?.user_id && activeRow.user_id !== input.userId) {
    console.warn(
      "[memory] upsertIncidentBundle: active non-expired row owned by another user",
    );
    return false;
  }

  if (activeRow?.user_id === input.userId) {
    if (!hasIncidentInputChanges(activeRow, input)) return false;

    const payload = buildIncidentPayload(
      entityId,
      input.userId,
      activeRow,
      input,
      true,
    );
    const { data, error } = await client
      .from("moon_incident_bundles")
      .update(payload)
      .eq("entity_id", entityId)
      .eq("user_id", input.userId)
      .gt("expires_at", now)
      .select("entity_id");

    if (error) {
      console.warn(
        "[memory] upsertIncidentBundle update failed:",
        error.message,
      );
      return false;
    }
    if ((data ?? []).length === 0) return false;

    track(
      input.userId,
      Events.MEMORY_INCIDENT_UPSERTED,
      {
        entity_id: entityId,
        session_count: payload.chat_session_ids.length,
        linked_session: Boolean(input.sessionId),
      },
      isSessionUuid(input.sessionId) ? input.sessionId : undefined,
    );
    return true;
  }

  if (!(await incidentEntityExists(entityId))) {
    console.warn(
      "[memory] upsertIncidentBundle: entity not found (incidents.entityExists)",
    );
    return false;
  }

  const { data: stale, error: staleError } = await client
    .from("moon_incident_bundles")
    .select("entity_id, user_id, chat_session_ids, metadata, expires_at")
    .eq("entity_id", entityId)
    .maybeSingle();

  if (staleError) {
    console.warn(
      "[memory] upsertIncidentBundle stale read failed:",
      staleError.message,
    );
    return false;
  }

  const staleRow = stale as IncidentBundleRow | null;
  const inherit = shouldInheritPointers(staleRow, input.userId);
  const reclaimPayload = buildIncidentPayload(
    entityId,
    input.userId,
    staleRow,
    input,
    inherit,
  );
  const freshPayload = buildIncidentPayload(
    entityId,
    input.userId,
    null,
    input,
    false,
  );

  const { data: reclaimedNull, error: nullError } = await client
    .from("moon_incident_bundles")
    .update(freshPayload)
    .eq("entity_id", entityId)
    .is("user_id", null)
    .select("entity_id");

  if (nullError) {
    console.warn(
      "[memory] upsertIncidentBundle null reclaim failed:",
      nullError.message,
    );
    return false;
  }
  if ((reclaimedNull ?? []).length > 0) {
    track(
      input.userId,
      Events.MEMORY_INCIDENT_UPSERTED,
      {
        entity_id: entityId,
        session_count: freshPayload.chat_session_ids.length,
        linked_session: Boolean(input.sessionId),
        reclaimed: "null_owner",
      },
      isSessionUuid(input.sessionId) ? input.sessionId : undefined,
    );
    return true;
  }

  const expiredPayload = inherit ? reclaimPayload : freshPayload;
  const { data: reclaimedExpired, error: expiredError } = await client
    .from("moon_incident_bundles")
    .update(expiredPayload)
    .eq("entity_id", entityId)
    .lte("expires_at", now)
    .select("entity_id");

  if (expiredError) {
    console.warn(
      "[memory] upsertIncidentBundle expired reclaim failed:",
      expiredError.message,
    );
    return false;
  }
  if ((reclaimedExpired ?? []).length > 0) {
    track(
      input.userId,
      Events.MEMORY_INCIDENT_UPSERTED,
      {
        entity_id: entityId,
        session_count: expiredPayload.chat_session_ids.length,
        linked_session: Boolean(input.sessionId),
        reclaimed: "expired",
      },
      isSessionUuid(input.sessionId) ? input.sessionId : undefined,
    );
    return true;
  }

  const { error: insertError } = await client
    .from("moon_incident_bundles")
    .insert(freshPayload);

  if (insertError) {
    console.warn(
      "[memory] upsertIncidentBundle insert failed:",
      insertError.message,
    );
    return false;
  }

  track(
    input.userId,
    Events.MEMORY_INCIDENT_UPSERTED,
    {
      entity_id: entityId,
      session_count: freshPayload.chat_session_ids.length,
      linked_session: Boolean(input.sessionId),
      reclaimed: "insert",
    },
    isSessionUuid(input.sessionId) ? input.sessionId : undefined,
  );
  return true;
}

async function fetchChatSliceBlock(
  userId: string,
  sessionIds: string[],
): Promise<string> {
  const { shown: ids } = capSessionIds(sessionIds);
  if (ids.length === 0) return "";

  const client = getStore();
  const { data: owned } = await client
    .from("chat_sessions")
    .select("id")
    .in("id", ids)
    .eq("user_id", userId);

  const ownedIds = ((owned ?? []) as Array<{ id: string }>).map((r) => r.id);
  if (ownedIds.length === 0) return "";

  const slices = await Promise.all(
    ownedIds.map(async (sessionId) => {
      const { data: messages } = await client
        .from("chat_messages")
        .select("role, content")
        .eq("session_id", sessionId)
        .order("created_at", { ascending: false })
        .limit(SLICES_PER_SESSION);

      const rows = (messages ?? []) as ChatMessageRow[];
      if (rows.length === 0) return null;

      const lines = rows
        .slice()
        .reverse()
        .map(
          (t) =>
            `${t.role === "user" ? "User" : "Moon"}: ${truncate(t.content, MAX_MESSAGE_CHARS)}`,
        );
      return `Session ${sessionId}:\n${lines.join("\n")}`;
    }),
  );

  const sections = slices.filter((s): s is string => s !== null);
  return sections.length
    ? `LINKED CHAT HISTORY:\n${sections.join("\n\n")}`
    : "";
}

/** Prefs + incident index + linked chat slices for support prompts. */
export async function buildMemoryPromptBlock(input: {
  userId?: string;
  query: string;
  sessionId?: string;
}): Promise<string> {
  if (!input.userId) return "";

  try {
    const [facts, { entityId, bundle }] = await Promise.all([
      listDurableFacts(input.userId),
      resolveIncidentBundle(input.query, input.userId),
    ]);

    const activeSessionId = input.sessionId?.toLowerCase();
    if (activeSessionId && entityId) {
      try {
        if (bundle) {
          await linkOwnedIncidentBundle({
            userId: input.userId,
            bundle,
            sessionId: activeSessionId,
          });
        } else {
          await upsertIncidentBundle({
            userId: input.userId,
            entityId,
            sessionId: activeSessionId,
          });
        }
      } catch (err) {
        console.warn("[memory] link session failed:", (err as Error).message);
      }
    }

    const parts: string[] = [];

    if (bundle) {
      const linkedIds = bundle.chat_session_ids.filter(
        (id) => id.toLowerCase() !== activeSessionId,
      );
      const { shown, total } = capSessionIds(linkedIds);
      const links = [
        `Entity: ${sanitizeForPrompt(bundle.entity_id)}`,
        shown.length ? formatSessionIdsLine(shown, total) : null,
      ].filter(isNonEmptyString);
      parts.push(`INCIDENT INDEX:\n${links.join("\n")}`);

      const chatBlock =
        shown.length > 0 ? await fetchChatSliceBlock(input.userId, shown) : "";
      if (chatBlock) parts.push(chatBlock);
    }

    if (facts.length) {
      parts.push(
        `USER MEMORY:\n${facts
          .map(
            (f) =>
              `- [${truncate(f.category, 40)}] ${truncate(f.content, MAX_FACT_CHARS)}`,
          )
          .join("\n")}`,
      );
    }

    const block = joinUnderBudget(parts);
    track(
      input.userId,
      Events.MEMORY_READ,
      {
        fact_count: facts.length,
        has_bundle: Boolean(bundle),
        has_content: Boolean(block),
        entity_id: entityId,
      },
      isSessionUuid(input.sessionId) ? input.sessionId : undefined,
    );
    return block;
  } catch (err) {
    console.warn("[memory] read failed:", (err as Error).message);
    return "";
  }
}
