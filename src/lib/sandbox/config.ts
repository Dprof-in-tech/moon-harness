/**
 * Sandbox configuration - single place that reads SANDBOX_* env vars
 * and Moon teammate trust ladder (L0–L3).
 */

import { isVmProviderConfigured } from "./vm-provider";

/** Moon teammate trust ladder — higher levels allow more autonomous writes. */
export const TRUST_LEVEL = {
  L0: 0,
  L1: 1,
  L2: 2,
  L3: 3,
} as const;

export type TrustLevel = (typeof TRUST_LEVEL)[keyof typeof TRUST_LEVEL];

/** Highest trust level with implemented runtime enforcement (Phase 3). */
export const MAX_IMPLEMENTED_TRUST_LEVEL = TRUST_LEVEL.L1;

const TRUST_LEVEL_LABELS: Record<TrustLevel, string> = {
  0: "L0",
  1: "L1",
  2: "L2",
  3: "L3",
};

export function trustLevelLabel(level: TrustLevel): string {
  return TRUST_LEVEL_LABELS[level];
}

/** Parse `L0`–`L3` or `0`–`3` from env / config input. */
export function parseTrustLevelInput(raw: string): TrustLevel | null {
  const normalized = raw.trim().toUpperCase();
  const match = /^L?([0-3])$/.exec(normalized);
  if (!match) return null;
  return Number(match[1]) as TrustLevel;
}

/**
 * Derive trust level when `MOON_TRUST_LEVEL` is unset.
 * Sandbox VM configured → L1 (sandbox exec tools); otherwise L0 (observe only).
 * Fix-loop tools still require separate fix-loop env on top of effective L1.
 */
export function deriveTrustLevelFromFlags(): TrustLevel {
  return isSandboxConfigured() ? TRUST_LEVEL.L1 : TRUST_LEVEL.L0;
}

/**
 * Operator-configured trust level. `MOON_TRUST_LEVEL` overrides flag derivation.
 * Unparseable values fail closed to L0 (never fall back to derivation).
 */
export function getConfiguredTrustLevel(): TrustLevel {
  const raw = process.env.MOON_TRUST_LEVEL;
  if (raw === undefined) return deriveTrustLevelFromFlags();
  const trimmed = raw.trim();
  if (!trimmed) {
    console.warn(
      "[trust] Invalid MOON_TRUST_LEVEL (empty), failing closed to L0",
    );
    return TRUST_LEVEL.L0;
  }
  const parsed = parseTrustLevelInput(trimmed);
  if (parsed === null) {
    console.warn(
      `[trust] Invalid MOON_TRUST_LEVEL="${trimmed}", failing closed to L0`,
    );
    return TRUST_LEVEL.L0;
  }
  return parsed;
}

/**
 * Effective trust for all capability checks — monotonic cap at
 * `MAX_IMPLEMENTED_TRUST_LEVEL` (configured L2/L3 → effective L1).
 */
export function getEffectiveTrustLevel(): TrustLevel {
  const configured = getConfiguredTrustLevel();
  return Math.min(configured, MAX_IMPLEMENTED_TRUST_LEVEL) as TrustLevel;
}

export function isTrustLevelAtLeast(
  level: TrustLevel,
  required: TrustLevel,
): boolean {
  return level >= required;
}

function warnIfConfiguredAboveMaxImplemented(): void {
  const configured = getConfiguredTrustLevel();
  if (configured > MAX_IMPLEMENTED_TRUST_LEVEL) {
    console.warn(
      `[trust] Configured ${trustLevelLabel(configured)} — L2/L3 capabilities not implemented; effective ${trustLevelLabel(getEffectiveTrustLevel())}`,
    );
  }
}

type TrustCapabilitySubject = "Sandbox tools" | "Fix loop";

function trustLevelDenialReason(
  subject: TrustCapabilitySubject,
  effective: TrustLevel,
  configured: TrustLevel,
): string {
  const verb = subject === "Sandbox tools" ? "require" : "requires";
  return `${subject} ${verb} trust level L1 (effective: ${trustLevelLabel(effective)}, configured: ${trustLevelLabel(configured)})`;
}

function getCapabilityTrustDenialReason(
  subject: TrustCapabilitySubject,
): string | null {
  if (!isSandboxConfigured()) {
    return "Sandbox VM is not configured";
  }
  const effective = getEffectiveTrustLevel();
  const configured = getConfiguredTrustLevel();
  if (!isTrustLevelAtLeast(effective, TRUST_LEVEL.L1)) {
    return trustLevelDenialReason(subject, effective, configured);
  }
  return null;
}

/** Human-readable reason when sandbox VM tools must not be exposed or run. */
export function getSandboxTrustDenialReason(): string | null {
  return getCapabilityTrustDenialReason("Sandbox tools");
}

/** Whether sandbox VM tools (`sandbox_exec`, read/write, etc.) may be exposed. */
export function isSandboxTrustAllowed(): boolean {
  return getSandboxTrustDenialReason() === null;
}

/** Human-readable reason when fix-loop tools must not run (for tool errors / logs). */
export function getFixLoopTrustDenialReason(): string | null {
  const trustDenial = getCapabilityTrustDenialReason("Fix loop");
  if (trustDenial) return trustDenial;

  warnIfConfiguredAboveMaxImplemented();

  if (process.env.SANDBOX_FIX_LOOP_ENABLED?.trim().toLowerCase() !== "true") {
    return "SANDBOX_FIX_LOOP_ENABLED is not true";
  }
  if (!process.env.SANDBOX_GITHUB_TOKEN?.trim()) {
    return "SANDBOX_GITHUB_TOKEN is not set";
  }
  return null;
}

/**
 * Whether fix-loop tools (`sandbox_seed_repo`, `sandbox_draft_pr`) may be
 * exposed or executed. Requires effective L1 plus fix-loop env.
 */
export function isFixLoopTrustAllowed(): boolean {
  return getFixLoopTrustDenialReason() === null;
}

const DEFAULT_IDLE_TIMEOUT_MS = 3_600_000; // 1 hour
const DEFAULT_MAX_SESSION_DURATION_MS = 86_400_000; // 24 hours
const DEFAULT_COMMAND_TIMEOUT_MS = 300_000; // 5 minutes
const HARD_MAX_COMMAND_TIMEOUT_MS = 600_000; // 10 minutes, never exceeded

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * True when every variable needed to create VMs and SSH into them is set.
 * Callers must check this before constructing sandbox managers/tools.
 */
export function isSandboxConfigured(): boolean {
  return Boolean(
    process.env.SANDBOX_SSH_PRIVATE_KEY?.trim() && isVmProviderConfigured(),
  );
}

export function getSandboxSshUsername(): string {
  return process.env.SANDBOX_SSH_USERNAME?.trim() || "moon";
}

/** Decoded PEM/OpenSSH private key used to reach sandbox VMs. */
export function getSandboxSshPrivateKey(): string {
  const raw = process.env.SANDBOX_SSH_PRIVATE_KEY?.trim() || "";
  if (!raw) throw new Error("SANDBOX_SSH_PRIVATE_KEY is required");
  // Accept either base64-encoded (documented) or raw PEM (convenient locally).
  if (raw.startsWith("-----BEGIN")) return raw;
  return Buffer.from(raw, "base64").toString("utf8");
}

export function getIdleTimeoutMs(): number {
  return envNumber("SANDBOX_IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS);
}

export function getMaxSessionDurationMs(): number {
  return envNumber(
    "SANDBOX_MAX_SESSION_DURATION_MS",
    DEFAULT_MAX_SESSION_DURATION_MS,
  );
}

/** Upper bound for a single command; tool-supplied timeouts are clamped to this. */
export function getMaxCommandTimeoutMs(): number {
  return Math.min(
    envNumber("SANDBOX_COMMAND_TIMEOUT_MS", DEFAULT_COMMAND_TIMEOUT_MS),
    HARD_MAX_COMMAND_TIMEOUT_MS,
  );
}

/**
 * Repos the fix loop may open draft PRs against (L1 trust), from
 * SANDBOX_FIX_LOOP_REPOS: comma-separated `owner/name`. Empty means no repo
 * is allowed (fail closed).
 */
export function getFixLoopRepoAllowlist(
  raw: string | undefined = process.env.SANDBOX_FIX_LOOP_REPOS,
): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(entry));
}

/**
 * Phase 2 autonomous fix loop: sandbox exec + draft PR only (no merge).
 * Requires L1 trust (see trust ladder) plus sandbox VM config and GitHub token.
 */
export function isSandboxFixLoopEnabled(): boolean {
  return isFixLoopTrustAllowed();
}

/** PAT or fine-grained token for pushing branches and opening draft PRs. */
export function getSandboxGithubToken(): string {
  const raw = process.env.SANDBOX_GITHUB_TOKEN?.trim() || "";
  if (!raw) throw new Error("SANDBOX_GITHUB_TOKEN is required for fix loop");
  return raw;
}
