/**
 * Sandbox tools for AI - exposes sandbox capabilities as AI tools.
 */

import { z } from "zod";
import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { createSessionManager, SandboxSession } from "./session-manager";
import { SSHExecutor } from "./ssh-executor";
import { estimateCommandTimeout, shellQuote, validatePath } from "./safety";
import {
  getFixLoopRepoAllowlist,
  getFixLoopTrustDenialReason,
  getMaxCommandTimeoutMs,
  getSandboxGithubToken,
  isSandboxFixLoopEnabled,
  isSandboxTrustAllowed,
} from "./config";
import { notifySandboxDraftPr, storeSandboxFixPrProvenance } from "./fix-pr";
import {
  recordIncidentOutcome,
  resolveIncidentBundleByChatSession,
  upsertIncidentBundle,
} from "@/lib/memory";
import { Events } from "@/lib/telemetry/events";
import { track } from "@/lib/telemetry/track-server";

const execFileAsync = promisify(execFile);

/** Relative path (inside a checkout) for the git bundle artifact on the VM. */
export const SANDBOX_DRAFT_PR_BUNDLE_REL = ".moon-draft-pr/bundle.bundle";

/** Max bundle size pushed from Moon host to VM for repo seeding (128 MiB). */
export const SANDBOX_SEED_BUNDLE_MAX_BYTES = 128 * 1024 * 1024;

/** Host-side seed bundle cache TTL (15 minutes). */
export const SANDBOX_SEED_CACHE_TTL_MS = 15 * 60_000;

/** Temp dir on the VM for host-pushed seed bundles (under session workspace). */
export const SANDBOX_SEED_BUNDLE_DIR = ".moon-seed";

/** Temp checkout dir prefix on the VM during seed materialize (suffix with seed id). */
export const SANDBOX_SEED_CHECKOUT_TEMP_PREFIX = "checkout-";

/** Max bundle size pulled from VM to Moon host (32 MiB). */
export const SANDBOX_DRAFT_PR_BUNDLE_MAX_BYTES = 32 * 1024 * 1024;

/** Git credential helper — reads token from GH_TOKEN env, not argv or remote URL. */
export const SANDBOX_GIT_CREDENTIAL_HELPER =
  "!f() { echo username=x-access-token; echo password=$GH_TOKEN; }; f";

export function sandboxGitRemoteUrl(owner: string, repo: string): string {
  return `https://github.com/${owner}/${repo}.git`;
}

export function sandboxResolveSessionPath(
  filePath: string,
  sessionWorkspacePath: string,
): string {
  return filePath.startsWith("/")
    ? filePath
    : path.posix.join(sessionWorkspacePath, filePath);
}

/** Absolute path for a host-pushed seed bundle in the session workspace. */
export function sandboxSeedBundlePath(
  sessionWorkspacePath: string,
  owner: string,
  repo: string,
): string {
  return path.posix.join(
    sessionWorkspacePath,
    SANDBOX_SEED_BUNDLE_DIR,
    `${owner}-${repo}.bundle`,
  );
}

export function sandboxSeedCheckoutTempPath(
  sessionWorkspacePath: string,
  seedId: string,
): string {
  return path.posix.join(
    sessionWorkspacePath,
    SANDBOX_SEED_BUNDLE_DIR,
    `${SANDBOX_SEED_CHECKOUT_TEMP_PREFIX}${seedId}.tmp`,
  );
}

/** Host seed cache directory for one repo/base (single bundle, overwritten on head advance). */
export function seedCacheDir(
  owner: string,
  repo: string,
  base: string,
): string {
  return path.join(
    os.tmpdir(),
    "moon-sandbox-seed-cache",
    `${owner}-${repo}`,
    base,
  );
}

/** Filesystem cache path for a host seed bundle (no tokens in path). */
export function seedCacheBundlePath(
  owner: string,
  repo: string,
  base: string,
): string {
  return path.join(seedCacheDir(owner, repo, base), "seed.bundle");
}

function seedCacheHeadPath(owner: string, repo: string, base: string): string {
  return path.join(seedCacheDir(owner, repo, base), "head.sha");
}

function parseSeedCacheHead(
  content: string,
): { headSha: string; size: number } | null {
  const [headSha, sizeRaw] = content.trim().split(/\s+/, 2);
  const size = Number(sizeRaw);
  if (!headSha || !Number.isFinite(size) || size < 0) {
    return null;
  }
  return { headSha, size };
}

function formatSeedCacheHead(headSha: string, bundleSize: number): string {
  return `${headSha} ${bundleSize}\n`;
}

export function assertSeedBundleWithinSizeCap(size: number): void {
  if (size > SANDBOX_SEED_BUNDLE_MAX_BYTES) {
    throw new Error(
      `Seed bundle exceeds max size (${SANDBOX_SEED_BUNDLE_MAX_BYTES} bytes)`,
    );
  }
}
/** Absolute bundle path under a git checkout (may be a session subdirectory). */
export function sandboxDraftPrBundlePath(
  checkoutPath: string,
  sessionWorkspacePath: string,
): string {
  return path.posix.join(
    sandboxResolveSessionPath(checkoutPath, sessionWorkspacePath),
    SANDBOX_DRAFT_PR_BUNDLE_REL,
  );
}
const ORDER_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIX_LOOP_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const MAX_FIX_LOOP_BRANCH_LEN = 200;

/** Safe git ref segment for fix-loop branch names (no shell metacharacters). */
export function validateFixLoopBranchName(branch: string): {
  valid: boolean;
  reason?: string;
} {
  const trimmed = branch.trim();
  if (!trimmed) return { valid: false, reason: "Branch name is empty" };
  if (trimmed.length > MAX_FIX_LOOP_BRANCH_LEN) {
    return { valid: false, reason: "Branch name too long" };
  }
  if (trimmed.startsWith("-") || trimmed.endsWith("/")) {
    return { valid: false, reason: "Invalid branch name" };
  }
  if (trimmed.includes("..")) {
    return { valid: false, reason: "Branch name may not contain .." };
  }
  if (!FIX_LOOP_BRANCH_RE.test(trimmed)) {
    return { valid: false, reason: "Branch name contains invalid characters" };
  }
  return { valid: true };
}

/** Strip credential material before returning git output to the model. */
export function redactGitCredentials(text: string, token?: string): string {
  let out = text
    .replace(/x-access-token:[^\s@]+@/gi, "x-access-token:[REDACTED]@")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  if (token) {
    out = out.split(token).join("[REDACTED]");
  }
  return out;
}

const GITHUB_API_VERSION = ["2022", "11", "28"].join("-");

export function parseFixLoopRepo(
  repo: string,
): { owner: string; repo: string } | null {
  const trimmed = repo.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const owner = trimmed.slice(0, slash);
  const name = trimmed.slice(slash + 1);
  if (!owner || !name || owner.includes("/") || name.includes("/")) return null;
  return { owner, repo: name };
}

export function isFixLoopRepoAllowed(owner: string, repo: string): boolean {
  return getFixLoopRepoAllowlist().includes(`${owner}/${repo}`.toLowerCase());
}

/** Shell command to verify a clean checkout and create a git bundle (base..HEAD) on the VM. */
export function buildSandboxGitBundleCommand(input: {
  workspacePath: string;
  base: string;
  bundlePath?: string;
}): string {
  const baseCheck = validateFixLoopBranchName(input.base);
  if (!baseCheck.valid) {
    throw new Error(baseCheck.reason ?? "Invalid base branch name");
  }

  const bundleTarget = input.bundlePath ?? SANDBOX_DRAFT_PR_BUNDLE_REL;
  const bundleDir = bundleTarget.includes("/")
    ? bundleTarget.replace(/\/[^/]+$/, "")
    : ".";
  const baseRef = `origin/${input.base.trim()}`;

  return [
    `cd ${shellQuote(input.workspacePath)}`,
    "git rev-parse --is-inside-work-tree >/dev/null",
    'test -z "$(git status --porcelain)"',
    `git rev-parse --verify ${shellQuote(baseRef)} >/dev/null || { printf '%s\\n' "Missing ${baseRef}; call sandbox_seed_repo first (private repos cannot be cloned on the VM)." >&2; exit 1; }`,
    `mkdir -p ${shellQuote(bundleDir)}`,
    `git bundle create ${shellQuote(bundleTarget)} ${shellQuote(`${baseRef}..HEAD`)}`,
    `git bundle verify ${shellQuote(bundleTarget)}`,
  ].join(" && ");
}

/** Refs passed to git bundle create so VM clone gets HEAD, branch, and origin/<base>. */
export function seedBundleCreateRefs(base: string): string[] {
  const branch = base.trim();
  return ["HEAD", branch, `origin/${branch}`];
}

/** Shell command to clone a host-pushed seed bundle into a working tree (no VM creds). */
export function buildSandboxSeedRepoCommand(input: {
  bundlePath: string;
  destPath: string;
  tempPath: string;
  remoteUrl: string;
  base: string;
}): string {
  const baseCheck = validateFixLoopBranchName(input.base);
  if (!baseCheck.valid) {
    throw new Error(baseCheck.reason ?? "Invalid base branch name");
  }
  const baseRef = `origin/${input.base.trim()}`;
  const baseBranch = input.base.trim();
  const temp = shellQuote(input.tempPath);
  const dest = shellQuote(input.destPath);
  const bundle = shellQuote(input.bundlePath);
  const remote = shellQuote(input.remoteUrl);
  const verify = shellQuote(baseRef);
  const branch = shellQuote(baseBranch);

  const materialize = [
    `rm -rf ${temp}`,
    `test ! -e ${dest}`,
    `git clone -b ${branch} ${bundle} ${temp}`,
    `cd ${temp}`,
    `git remote set-url origin ${remote}`,
    `git rev-parse --verify ${verify} >/dev/null`,
    `git merge-base --is-ancestor ${verify} HEAD`,
    `test -n "$(git ls-files | head -n1)"`,
    `mv ${temp} ${dest}`,
  ].join(" && ");

  return `( ${materialize} ) || { rm -rf ${temp}; exit 1; }`;
}

async function runGitCapture(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  });
  return stdout.trim();
}

/** Resolve remote branch tip SHA (host creds) for seed cache keying. */
export async function resolveRemoteHeadSha(input: {
  token: string;
  owner: string;
  repo: string;
  base: string;
}): Promise<string> {
  const base = input.base.trim();
  const remoteUrl = sandboxGitRemoteUrl(input.owner, input.repo);
  const ls = gitWithCredentials(input.token, [
    "ls-remote",
    "--heads",
    remoteUrl,
    base,
  ]);
  const stdout = await runGitCapture(process.cwd(), ls.args, ls.env);
  const line = stdout.split("\n").find((row) => row.trim().length > 0);
  const sha = line?.split("\t")[0]?.trim();
  if (!sha) {
    throw new Error(`Could not resolve remote head for ${input.base}`);
  }
  return sha;
}

export async function readCachedSeedBundle(
  owner: string,
  repo: string,
  base: string,
  headSha: string,
): Promise<Buffer | null> {
  const cachePath = seedCacheBundlePath(owner, repo, base);
  const headPath = seedCacheHeadPath(owner, repo, base);
  try {
    const parsed = parseSeedCacheHead(await fs.readFile(headPath, "utf8"));
    if (!parsed || parsed.headSha !== headSha) {
      return null;
    }
    const stat = await fs.stat(cachePath);
    if (stat.size !== parsed.size) {
      return null;
    }
    if (Date.now() - stat.mtimeMs > SANDBOX_SEED_CACHE_TTL_MS) {
      return null;
    }
    assertSeedBundleWithinSizeCap(stat.size);
    return await fs.readFile(cachePath);
  } catch {
    return null;
  }
}

export async function writeCachedSeedBundle(
  owner: string,
  repo: string,
  base: string,
  headSha: string,
  bundlePath: string,
): Promise<void> {
  const cacheDir = seedCacheDir(owner, repo, base);
  const cachePath = seedCacheBundlePath(owner, repo, base);
  const headPath = seedCacheHeadPath(owner, repo, base);
  const writeId = randomUUID();
  const bundleTmp = `${cachePath}.${writeId}.tmp`;
  const headTmp = `${headPath}.${writeId}.tmp`;

  await fs.mkdir(cacheDir, { recursive: true });
  try {
    await fs.copyFile(bundlePath, bundleTmp);
    const { size } = await fs.stat(bundleTmp);
    assertSeedBundleWithinSizeCap(size);
    await fs.writeFile(headTmp, formatSeedCacheHead(headSha, size), "utf8");
    await fs.rename(bundleTmp, cachePath);
    await fs.rename(headTmp, headPath);
  } catch (error) {
    await fs.rm(bundleTmp, { force: true }).catch(() => {});
    await fs.rm(headTmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function runGit(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<void> {
  await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  });
}

export function gitWithCredentials(
  token: string,
  args: string[],
): { args: string[]; env: Record<string, string> } {
  return {
    args: ["-c", `credential.helper=${SANDBOX_GIT_CREDENTIAL_HELPER}`, ...args],
    env: { GH_TOKEN: token },
  };
}

/**
 * Host-side: clone allowlisted repo and create a seed bundle for the VM.
 * Token stays in Node process memory only.
 */
export async function createSeedRepoBundle(input: {
  token: string;
  owner: string;
  repo: string;
  base: string;
}): Promise<Buffer> {
  const baseCheck = validateFixLoopBranchName(input.base);
  if (!baseCheck.valid) {
    throw new Error(baseCheck.reason ?? "Invalid base branch name");
  }

  const base = input.base.trim();
  const headSha = await resolveRemoteHeadSha({
    token: input.token,
    owner: input.owner,
    repo: input.repo,
    base,
  });
  const cached = await readCachedSeedBundle(
    input.owner,
    input.repo,
    base,
    headSha,
  );
  if (cached) {
    return cached;
  }

  const tmpRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "moon-sandbox-seed-"),
  );
  const repoDir = path.join(tmpRoot, "repo");
  const bundlePath = path.join(tmpRoot, "seed.bundle");
  const remoteUrl = sandboxGitRemoteUrl(input.owner, input.repo);

  try {
    const clone = gitWithCredentials(input.token, [
      "clone",
      "--branch",
      base,
      "--single-branch",
      remoteUrl,
      "repo",
    ]);
    await runGit(tmpRoot, clone.args, clone.env);
    await runGit(repoDir, [
      "bundle",
      "create",
      bundlePath,
      ...seedBundleCreateRefs(base),
    ]);
    await runGit(repoDir, ["bundle", "verify", bundlePath]);
    const stat = await fs.stat(bundlePath);
    assertSeedBundleWithinSizeCap(stat.size);
    await writeCachedSeedBundle(
      input.owner,
      input.repo,
      base,
      headSha,
      bundlePath,
    );
    return await fs.readFile(bundlePath);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Clone on the Moon host, apply a bundle from the sandbox VM, and push the branch.
 * Token stays in Node process memory only — never written to the VM or temp files.
 */
export async function pushBranchFromSandboxBundle(input: {
  token: string;
  owner: string;
  repo: string;
  branch: string;
  base: string;
  bundleBytes: Buffer;
}): Promise<void> {
  const branchCheck = validateFixLoopBranchName(input.branch);
  if (!branchCheck.valid) {
    throw new Error(branchCheck.reason ?? "Invalid branch name");
  }
  const baseCheck = validateFixLoopBranchName(input.base);
  if (!baseCheck.valid) {
    throw new Error(baseCheck.reason ?? "Invalid base branch name");
  }

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "moon-sandbox-pr-"));
  const bundlePath = path.join(tmpRoot, "bundle.bundle");
  const repoDir = path.join(tmpRoot, "repo");
  const remoteUrl = sandboxGitRemoteUrl(input.owner, input.repo);

  try {
    await fs.writeFile(bundlePath, Uint8Array.from(input.bundleBytes));
    const clone = gitWithCredentials(input.token, [
      "clone",
      "--branch",
      input.base.trim(),
      "--single-branch",
      remoteUrl,
      "repo",
    ]);
    await runGit(tmpRoot, clone.args, clone.env);
    await runGit(repoDir, ["bundle", "verify", bundlePath]);
    await runGit(repoDir, [
      "fetch",
      bundlePath,
      `HEAD:refs/heads/${input.branch.trim()}`,
    ]);
    const push = gitWithCredentials(input.token, [
      "push",
      "-u",
      "origin",
      input.branch.trim(),
    ]);
    await runGit(repoDir, push.args, push.env);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

interface DraftPrResult {
  url: string;
  number: number;
  created: boolean;
}

/** Open a draft PR or return an existing open PR for the same head branch. */
export async function createOrGetDraftPullRequest(input: {
  token: string;
  owner: string;
  repo: string;
  title: string;
  body: string;
  head: string;
  base: string;
}): Promise<DraftPrResult> {
  const headers = {
    Authorization: `Bearer ${input.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "Content-Type": "application/json",
  };
  const headRef = `${input.owner}:${input.head}`;
  const listUrl = `https://api.github.com/repos/${input.owner}/${input.repo}/pulls?state=open&head=${encodeURIComponent(headRef)}`;
  const listRes = await fetch(listUrl, { headers });
  if (!listRes.ok) {
    throw new Error(`GitHub list PRs failed: ${listRes.status}`);
  }
  const existing = (await listRes.json()) as Array<{
    number: number;
    html_url: string;
  }>;
  if (existing.length > 0) {
    const pr = existing[0];
    return { url: pr.html_url, number: pr.number, created: false };
  }

  const createRes = await fetch(
    `https://api.github.com/repos/${input.owner}/${input.repo}/pulls`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: true,
      }),
    },
  );
  if (!createRes.ok) {
    const detail = await createRes.text();
    throw new Error(
      `GitHub create draft PR failed: ${createRes.status} ${detail}`,
    );
  }
  const created = (await createRes.json()) as {
    number: number;
    html_url: string;
  };
  return { url: created.html_url, number: created.number, created: true };
}

type ToolFailure = { success: false; error: string };

function failure(error: unknown): ToolFailure {
  return {
    success: false,
    error: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Live output event for a command run. Structurally identical to
 * ChatStreamToolOutput in @/lib/chat/sse so it can be forwarded as-is.
 */
export interface SandboxOutputEvent {
  runId: string;
  tool: string;
  command?: string;
  stream?: "stdout" | "stderr";
  text?: string;
  done?: boolean;
  exitCode?: number;
  error?: string;
}

export interface SandboxToolOptions {
  /** Receives live output while commands run (start, chunks, done). */
  onOutput?: (event: SandboxOutputEvent) => void;
  /** Web chat session id — stored on incident bundle metadata when fix loop succeeds. */
  sessionId?: string;
  /** Test hook: override server-side git push (defaults to pushBranchFromSandboxBundle). */
  pushBranchFromSandboxBundle?: typeof pushBranchFromSandboxBundle;
  /** Test hook: override host-side seed bundle creation (defaults to createSeedRepoBundle). */
  createSeedRepoBundle?: typeof createSeedRepoBundle;
}

/** Flush interval for coalescing output chunks before emitting. */
const OUTPUT_FLUSH_MS = 150;
/** Flush immediately once this much text is buffered for one stream. */
const OUTPUT_FLUSH_CHARS = 4_000;

/**
 * Buffers stdout/stderr chunks and emits them at most every OUTPUT_FLUSH_MS,
 * so a chatty command doesn't turn into thousands of SSE events.
 */
function createOutputRun(
  tool: string,
  command: string,
  onOutput: NonNullable<SandboxToolOptions["onOutput"]>,
) {
  const runId = randomUUID();
  const pending: Record<"stdout" | "stderr", string> = {
    stdout: "",
    stderr: "",
  };
  let timer: NodeJS.Timeout | null = null;
  let finished = false;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const stream of ["stdout", "stderr"] as const) {
      if (pending[stream]) {
        onOutput({ runId, tool, stream, text: pending[stream] });
        pending[stream] = "";
      }
    }
  };

  onOutput({ runId, tool, command });

  return {
    runId,
    write(text: string, stream: "stdout" | "stderr") {
      if (finished) return;
      pending[stream] += text;
      if (pending[stream].length >= OUTPUT_FLUSH_CHARS) {
        flush();
      } else if (!timer) {
        timer = setTimeout(flush, OUTPUT_FLUSH_MS);
      }
    },
    finish(result: { exitCode?: number; error?: string }) {
      if (finished) return;
      finished = true;
      flush();
      onOutput({ runId, tool, done: true, ...result });
    },
  };
}

/**
 * Create sandbox tools with session context.
 */
export function createSandboxTools(
  userId: string,
  options: SandboxToolOptions = {},
) {
  const sessionManager = createSessionManager();
  const {
    onOutput,
    sessionId,
    pushBranchFromSandboxBundle: pushBranchImpl = pushBranchFromSandboxBundle,
    createSeedRepoBundle: createSeedImpl = createSeedRepoBundle,
  } = options;
  const fixLoopEnabled = isSandboxFixLoopEnabled();
  const recordedSandboxSessionOutcomes = new Set<string>();
  const NEW_SANDBOX_SESSION_MS = 120_000;

  /** Resolve the user's session and its executor; stamps activity along the way. */
  const acquire = async (): Promise<{
    session: SandboxSession;
    executor: SSHExecutor;
  }> => {
    const session = await sessionManager.getOrCreateSession(userId);
    const executor = await sessionManager.getExecutor(session.id);

    if (
      sessionId &&
      !recordedSandboxSessionOutcomes.has(session.id) &&
      Date.now() - session.createdAt < NEW_SANDBOX_SESSION_MS
    ) {
      recordedSandboxSessionOutcomes.add(session.id);
      void (async () => {
        try {
          const bundle = await resolveIncidentBundleByChatSession(
            userId,
            sessionId,
          );
          if (!bundle) {
            recordedSandboxSessionOutcomes.delete(session.id);
            return;
          }
          const recorded = await recordIncidentOutcome({
            entityId: bundle.entityId,
            userId,
            kind: "sandbox_session_opened",
            summary: "Sandbox session opened",
            payload: { sandbox_session_id: session.id },
          });
          if (!recorded) {
            recordedSandboxSessionOutcomes.delete(session.id);
          }
        } catch (err) {
          recordedSandboxSessionOutcomes.delete(session.id);
          console.warn(
            "[sandbox] sandbox_session_opened outcome failed:",
            (err as Error).message,
          );
        }
      })();
    }

    return { session, executor };
  };

  const maxTimeoutMs = getMaxCommandTimeoutMs();

  return {
    /**
     * Execute a shell command on the sandbox VM.
     */
    sandbox_exec: {
      description:
        'Execute a shell command in the sandbox session. Use for running scripts, starting services, testing code, searching files, or any command-line work; Docker, Node.js, Go, and Python are available and you run as an unprivileged user (no sudo). Every session is confined to its own workspace directory: commands run there by default, and files you create, read or search live there - a file written as "hello.js" runs with "node hello.js". Nothing outside the session workspace belongs to this session.',
      inputSchema: z.object({
        command: z
          .string()
          .describe(
            'Shell command to execute (e.g., "npm test", "docker ps", "go build")',
          ),
        timeout: z
          .number()
          .optional()
          .describe(
            `Timeout in seconds (default: auto-estimated based on command type, max: ${Math.floor(maxTimeoutMs / 1000)})`,
          ),
        cwd: z
          .string()
          .optional()
          .describe(
            "Working directory, relative to the session workspace or an absolute path inside it (default: workspace root)",
          ),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe("Environment variables to set for the command"),
      }),
      execute: async (params: {
        command: string;
        timeout?: number;
        cwd?: string;
        env?: Record<string, string>;
      }) => {
        const run = onOutput
          ? createOutputRun("sandbox_exec", params.command, onOutput)
          : null;
        try {
          const { executor } = await acquire();

          const requested = params.timeout
            ? params.timeout * 1000
            : estimateCommandTimeout(params.command);
          const timeoutMs = Math.min(requested, maxTimeoutMs);

          const result = await executor.exec(params.command, {
            timeout: timeoutMs,
            cwd: params.cwd,
            env: params.env,
            stream: run ? (text, stream) => run.write(text, stream) : undefined,
          });

          run?.finish({ exitCode: result.exitCode });

          return {
            success: result.exitCode === 0,
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            ...(result.signal ? { signal: result.signal } : {}),
            ...(result.truncated ? { truncated: true } : {}),
          };
        } catch (error) {
          run?.finish({
            error: error instanceof Error ? error.message : String(error),
          });
          return failure(error);
        }
      },
    },

    /**
     * Wait for a fresh VM to finish installing tooling, streaming its provisioning log.
     */
    sandbox_wait_ready: {
      description:
        "Wait until the sandbox VM has finished installing its tooling (Docker, Node.js, Go, Python). Call this when sandbox_status reports provisioned=false or a command fails because a tool is missing on a fresh VM. Streams the provisioning log while waiting; returns immediately if already provisioned.",
      inputSchema: z.object({
        timeout: z
          .number()
          .optional()
          .describe("Max seconds to wait (default 600)"),
      }),
      execute: async (params: { timeout?: number }) => {
        const run = onOutput
          ? createOutputRun(
              "sandbox_wait_ready",
              "waiting for VM provisioning",
              onOutput,
            )
          : null;
        try {
          const { executor } = await acquire();
          const timeoutMs = Math.min((params.timeout ?? 600) * 1000, 600_000);
          const startedAt = Date.now();

          await executor.waitForProvisioned({
            timeout: timeoutMs,
            stream: run ? (text, stream) => run.write(text, stream) : undefined,
          });

          run?.finish({ exitCode: 0 });
          return {
            success: true,
            provisioned: true,
            waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
          };
        } catch (error) {
          run?.finish({
            error: error instanceof Error ? error.message : String(error),
          });
          return failure(error);
        }
      },
    },

    /**
     * Read a file from the sandbox VM.
     */
    sandbox_read: {
      description:
        "Read a text file from the sandbox session workspace. Use for inspecting code, logs, configuration files, or any text files the session has created.",
      inputSchema: z.object({
        path: z
          .string()
          .describe(
            "File path to read, relative to the session workspace or an absolute path inside it",
          ),
      }),
      execute: async (params: { path: string }) => {
        try {
          const { executor } = await acquire();
          const content = await executor.readFile(params.path);
          return { success: true, content };
        } catch (error) {
          return failure(error);
        }
      },
    },

    /**
     * Write a file to the sandbox VM.
     */
    sandbox_write: {
      description:
        "Write a text file into the sandbox session workspace (creates or overwrites). Use for creating scripts, configuration files, test data, or any text files.",
      inputSchema: z.object({
        path: z
          .string()
          .describe(
            "File path to write, relative to the session workspace or an absolute path inside it",
          ),
        content: z.string().describe("File content to write"),
      }),
      execute: async (params: { path: string; content: string }) => {
        try {
          const { executor } = await acquire();
          await executor.writeFile(params.path, params.content);
          return { success: true };
        } catch (error) {
          return failure(error);
        }
      },
    },

    /**
     * List files in a directory on the sandbox VM.
     */
    sandbox_list: {
      description:
        "List files and directories in the sandbox session workspace. Use for exploring the workspace, checking build outputs, or verifying file structure. For recursive searches use sandbox_exec with find/grep.",
      inputSchema: z.object({
        path: z
          .string()
          .optional()
          .describe(
            "Directory to list, relative to the session workspace or an absolute path inside it (default: workspace root)",
          ),
      }),
      execute: async (params: { path?: string }) => {
        try {
          const { session, executor } = await acquire();
          const files = await executor.listFiles(
            params.path || session.workspacePath,
          );
          return { success: true, files };
        } catch (error) {
          return failure(error);
        }
      },
    },

    /**
     * Stop the session's VM (keeps the workspace; restarts on next use).
     */
    sandbox_stop: {
      description:
        'Stop the sandbox VM for this session when the user is done for now ("take down", "shut down", "stop the sandbox"). Files in the session workspace are kept and the VM restarts automatically the next time a sandbox tool is used (~1 minute). Prefer this over sandbox_destroy unless the user explicitly wants everything deleted.',
      inputSchema: z.object({}),
      execute: async () => {
        try {
          const session = await sessionManager.getUserSession(userId);
          if (!session) {
            return {
              success: true,
              status: "no-session",
              message: "No sandbox session exists for this user.",
            };
          }
          if (session.status === "stopped") {
            return {
              success: true,
              status: "already-stopped",
              sessionId: session.id,
            };
          }
          await sessionManager.stopSession(session.id);
          return {
            success: true,
            status: "stopped",
            sessionId: session.id,
            message:
              "Sandbox VM stopped. Workspace files are preserved; it will restart on next use.",
          };
        } catch (error) {
          return failure(error);
        }
      },
    },

    /**
     * Delete the session's VM and workspace entirely.
     */
    sandbox_destroy: {
      description:
        'Permanently delete the sandbox VM and this session\'s workspace, including all files. Irreversible. Use only when the user explicitly asks to delete/destroy/reset the sandbox; for "stop", "shut down" or "take down" use sandbox_stop instead. A fresh session is created on the next sandbox use.',
      inputSchema: z.object({
        confirm: z
          .literal(true)
          .describe(
            "Must be true; the user has explicitly asked to delete the sandbox and its files",
          ),
      }),
      execute: async () => {
        try {
          const session = await sessionManager.getUserSession(userId);
          if (!session) {
            return {
              success: true,
              status: "no-session",
              message: "No sandbox session exists for this user.",
            };
          }
          await sessionManager.deleteSession(session.id);
          return {
            success: true,
            status: "destroyed",
            sessionId: session.id,
            message:
              "Sandbox VM and workspace deleted. A new session will be created on next use.",
          };
        } catch (error) {
          return failure(error);
        }
      },
    },

    /**
     * Check sandbox VM status and running services.
     */
    sandbox_status: {
      description:
        "Check the status of the sandbox VM and running services without starting or restarting anything. Use for verifying the environment is ready (provisioned=false means tooling is still installing on a fresh VM), checking resource usage, or debugging issues.",
      inputSchema: z.object({}),
      execute: async () => {
        try {
          // Read-only: never create or restart a VM just to report on it.
          const existing = await sessionManager.getUserSession(userId);
          if (!existing) {
            return {
              success: true,
              status: "no-session",
              message:
                "No sandbox session yet; one is created on the first sandbox_exec/read/write.",
            };
          }
          if (existing.status !== "running") {
            return {
              success: true,
              status: existing.status,
              sessionId: existing.id,
              vmName: existing.vmName,
              message:
                existing.status === "stopped"
                  ? "Sandbox VM is stopped; workspace preserved. It restarts automatically on the next sandbox command."
                  : `Sandbox session is ${existing.status}.`,
            };
          }

          const { session, executor } = await acquire();

          const vmStatus = {
            sessionId: session.id,
            vmName: session.vmName,
            vmHost: session.vmHost,
            status: session.status,
            workspacePath: session.workspacePath,
            createdAt: new Date(session.createdAt).toISOString(),
            lastActivityAt: new Date(session.lastActivityAt).toISOString(),
          };

          const probe = async (
            command: string,
            fallback: string,
          ): Promise<string> => {
            try {
              const result = await executor.exec(command, { timeout: 5_000 });
              return result.exitCode === 0 ? result.stdout.trim() : fallback;
            } catch {
              return fallback;
            }
          };

          const [provisioned, docker, disk, memory] = await Promise.all([
            executor.isProvisioned(),
            probe("docker --version", "not available"),
            probe("df -h /workspace | tail -1", "unknown"),
            probe("free -h | grep Mem", "unknown"),
          ]);

          return {
            success: true,
            vm: vmStatus,
            // False while the startup script is still installing Docker/Node/Go/Python.
            provisioned,
            docker,
            disk,
            memory,
          };
        } catch (error) {
          return failure(error);
        }
      },
    },

    ...(fixLoopEnabled
      ? {
          /**
           * Seed an allowlisted private repo onto the VM without GitHub credentials.
           */
          sandbox_seed_repo: {
            description:
              "Phase 2 fix loop: materialize an allowlisted repo checkout on the VM from a host-pushed git bundle (SANDBOX_FIX_LOOP_REPOS). Call before editing — private repos cannot be git cloned on the VM. Sets origin/<base> for later sandbox_draft_pr. Token never enters the VM.",
            inputSchema: z.object({
              repo: z
                .string()
                .describe("Repository in owner/name format (e.g. acme/app)"),
              destPath: z
                .string()
                .describe(
                  "Destination directory under the session workspace (e.g. moon)",
                ),
              base: z
                .string()
                .optional()
                .describe("Base branch to seed (default: main)"),
            }),
            execute: async (params: {
              repo: string;
              destPath: string;
              base?: string;
            }) => {
              const trustDenial = getFixLoopTrustDenialReason();
              if (trustDenial) {
                return { success: false, error: trustDenial };
              }

              const parsed = parseFixLoopRepo(params.repo);
              if (!parsed || !isFixLoopRepoAllowed(parsed.owner, parsed.repo)) {
                return {
                  success: false,
                  error: `Repo not allowlisted for fix loop: ${params.repo}`,
                };
              }

              const baseBranch = params.base?.trim() || "main";
              const baseCheck = validateFixLoopBranchName(baseBranch);
              if (!baseCheck.valid) {
                return { success: false, error: baseCheck.reason };
              }

              let session: SandboxSession | undefined;
              let executor: SSHExecutor | undefined;
              let seedBundlePath: string | undefined;
              let tempCheckoutPath: string | undefined;
              const token = getSandboxGithubToken();

              try {
                const acquired = await acquire();
                session = acquired.session;
                executor = acquired.executor;

                const destFullPath = sandboxResolveSessionPath(
                  params.destPath,
                  session.workspacePath,
                );
                const destCheck = validatePath(
                  destFullPath,
                  session.workspacePath,
                );
                if (!destCheck.valid) {
                  return {
                    success: false,
                    error: destCheck.reason ?? "Invalid destPath",
                  };
                }

                seedBundlePath = sandboxSeedBundlePath(
                  session.workspacePath,
                  parsed.owner,
                  parsed.repo,
                );
                tempCheckoutPath = sandboxSeedCheckoutTempPath(
                  session.workspacePath,
                  randomUUID(),
                );

                const bundleBytes = await createSeedImpl({
                  token,
                  owner: parsed.owner,
                  repo: parsed.repo,
                  base: baseBranch,
                });

                await executor.mkdir(SANDBOX_SEED_BUNDLE_DIR);
                await executor.writeFileBytes(seedBundlePath, bundleBytes);

                const seedCmd = buildSandboxSeedRepoCommand({
                  bundlePath: seedBundlePath,
                  destPath: destFullPath,
                  tempPath: tempCheckoutPath,
                  remoteUrl: sandboxGitRemoteUrl(parsed.owner, parsed.repo),
                  base: baseBranch,
                });
                const seedResult = await executor.exec(seedCmd, {
                  timeout: 300_000,
                  internal: true,
                });
                if (seedResult.exitCode !== 0) {
                  return {
                    success: false,
                    error:
                      "Failed to materialize repo from seed bundle (destination unchanged; retry is safe)",
                    exitCode: seedResult.exitCode,
                    stderr: redactGitCredentials(seedResult.stderr, token),
                    stdout: redactGitCredentials(seedResult.stdout, token),
                  };
                }

                return {
                  success: true,
                  workspacePath: destFullPath,
                  base: baseBranch,
                  sessionId: session.id,
                };
              } catch (error) {
                const msg =
                  error instanceof Error ? error.message : String(error);
                return {
                  success: false,
                  error: redactGitCredentials(msg, token),
                };
              } finally {
                if (executor) {
                  if (tempCheckoutPath) {
                    try {
                      await executor.exec(
                        `rm -rf ${shellQuote(tempCheckoutPath)}`,
                        { timeout: 10_000, cwd: null, internal: true },
                      );
                    } catch {
                      // Best-effort cleanup of temp checkout dir.
                    }
                  }
                  if (seedBundlePath) {
                    try {
                      await executor.exec(
                        `rm -f ${shellQuote(seedBundlePath)}; rmdir ${shellQuote(path.posix.dirname(seedBundlePath))} 2>/dev/null || true`,
                        { timeout: 10_000, cwd: null },
                      );
                    } catch {
                      // Best-effort cleanup of seed bundle artifact.
                    }
                  }
                }
              }
            },
          },

          /**
           * Push a branch from the session workspace and open (or reuse) a draft PR.
           * L1 trust: allowlisted repos only, draft PRs never merge.
           */
          sandbox_draft_pr: {
            description:
              "Phase 2 fix loop: bundle commits from the session workspace, push from the Moon host, and open a draft GitHub pull request (never merge). Allowlisted repos only (SANDBOX_FIX_LOOP_REPOS). GitHub token never enters the VM. Call after reproducing a bug, applying a patch, and running tests. When an entity id is in scope, it is stored on the incident bundle metadata.",
            inputSchema: z.object({
              repo: z
                .string()
                .describe("Repository in owner/name format (e.g. acme/app)"),
              branch: z
                .string()
                .describe("Branch name to push and open as PR head"),
              title: z.string().describe("Draft PR title"),
              body: z
                .string()
                .describe(
                  "Draft PR description (use repo PR template sections)",
                ),
              base: z
                .string()
                .optional()
                .describe("Base branch (default: main)"),
              workspacePath: z
                .string()
                .describe(
                  "Path to the git checkout inside the session workspace (directory containing .git)",
                ),
              entityId: z
                .string()
                .optional()
                .describe(
                  "UUID of the affected record. Written to incident bundle metadata on success",
                ),
            }),
            execute: async (params: {
              repo: string;
              branch: string;
              title: string;
              body: string;
              base?: string;
              workspacePath: string;
              entityId?: string;
            }) => {
              const trustDenial = getFixLoopTrustDenialReason();
              if (trustDenial) {
                return { success: false, error: trustDenial };
              }

              const parsed = parseFixLoopRepo(params.repo);
              if (!parsed || !isFixLoopRepoAllowed(parsed.owner, parsed.repo)) {
                return {
                  success: false,
                  error: `Repo not allowlisted for fix loop: ${params.repo}`,
                };
              }

              const branchCheck = validateFixLoopBranchName(params.branch);
              if (!branchCheck.valid) {
                return { success: false, error: branchCheck.reason };
              }

              const entityId = params.entityId?.trim().toLowerCase();
              if (entityId && !ORDER_UUID_RE.test(entityId)) {
                return { success: false, error: "Invalid entityId UUID" };
              }

              let session: SandboxSession | undefined;
              let executor: SSHExecutor | undefined;
              let bundlePath: string | undefined;
              const token = getSandboxGithubToken();
              const baseBranch = params.base?.trim() || "main";
              try {
                const acquired = await acquire();
                session = acquired.session;
                executor = acquired.executor;

                const workspaceCheck = validatePath(
                  params.workspacePath,
                  session.workspacePath,
                );
                if (!workspaceCheck.valid) {
                  return {
                    success: false,
                    error: workspaceCheck.reason ?? "Invalid workspacePath",
                  };
                }

                bundlePath = sandboxDraftPrBundlePath(
                  params.workspacePath,
                  session.workspacePath,
                );
                const bundleCmd = buildSandboxGitBundleCommand({
                  workspacePath: params.workspacePath,
                  base: baseBranch,
                  bundlePath,
                });
                const bundleResult = await executor.exec(bundleCmd, {
                  timeout: 180_000,
                });
                if (bundleResult.exitCode !== 0) {
                  return {
                    success: false,
                    error:
                      "git bundle failed (clean working tree? origin/<base> must exist from VM clone — no fetch on VM)",
                    exitCode: bundleResult.exitCode,
                    stderr: redactGitCredentials(bundleResult.stderr, token),
                    stdout: redactGitCredentials(bundleResult.stdout, token),
                  };
                }

                const bundleStat = await executor.statFile(bundlePath);
                if (bundleStat.size > SANDBOX_DRAFT_PR_BUNDLE_MAX_BYTES) {
                  return {
                    success: false,
                    error: `Bundle exceeds max size (${SANDBOX_DRAFT_PR_BUNDLE_MAX_BYTES} bytes)`,
                  };
                }

                const bundleBytes = await executor.readFileBytes(bundlePath);

                await pushBranchImpl({
                  token,
                  owner: parsed.owner,
                  repo: parsed.repo,
                  branch: params.branch.trim(),
                  base: baseBranch,
                  bundleBytes,
                });

                const pr = await createOrGetDraftPullRequest({
                  token,
                  owner: parsed.owner,
                  repo: parsed.repo,
                  title: params.title,
                  body: params.body,
                  head: params.branch,
                  base: baseBranch,
                });

                track(userId, Events.SANDBOX_DRAFT_PR_OPENED, {
                  repo: params.repo,
                  branch: params.branch,
                  pr_number: pr.number,
                  created: pr.created,
                  entity_id: entityId ?? null,
                });

                // Provenance for CI webhook thread resolution — store before
                // bundle/notify so a fast check_suite webhook can resolve Redis.
                try {
                  await storeSandboxFixPrProvenance({
                    userId,
                    chatSessionId: sessionId,
                    entityId,
                    prUrl: pr.url,
                  });
                } catch (err) {
                  console.warn(
                    "[sandbox] draft PR provenance store threw:",
                    (err as Error).message,
                  );
                }

                let metadataWritten = false;
                if (entityId) {
                  metadataWritten = await upsertIncidentBundle({
                    userId,
                    entityId,
                    sessionId,
                    metadata: {
                      sandbox_fix_pr_url: pr.url,
                      sandbox_session_id: session.id,
                      sandbox_fix_at: new Date().toISOString(),
                    },
                  });

                  if (metadataWritten) {
                    try {
                      await recordIncidentOutcome({
                        entityId,
                        userId,
                        kind: "sandbox_draft_pr_opened",
                        summary: `Draft PR #${pr.number} opened`,
                        payload: {
                          repo: params.repo,
                          branch: params.branch,
                          pr_number: pr.number,
                          pr_url: pr.url,
                        },
                      });
                    } catch (err) {
                      console.warn(
                        "[sandbox] sandbox_draft_pr_opened outcome failed:",
                        (err as Error).message,
                      );
                    }
                  }
                }

                track(userId, Events.SANDBOX_FIX_LOOP_COMPLETED, {
                  repo: params.repo,
                  branch: params.branch,
                  pr_url: pr.url,
                  metadata_written: metadataWritten,
                  entity_id: entityId ?? null,
                });

                // A notifier problem must never fail an opened PR.
                try {
                  await notifySandboxDraftPr({
                    userId,
                    chatSessionId: sessionId,
                    entityId,
                    repo: params.repo,
                    branch: params.branch,
                    prUrl: pr.url,
                  });
                } catch (err) {
                  console.warn(
                    "[sandbox] draft PR notify threw:",
                    (err as Error).message,
                  );
                }

                return {
                  success: true,
                  prUrl: pr.url,
                  prNumber: pr.number,
                  created: pr.created,
                  metadataWritten,
                  sessionId: session.id,
                };
              } catch (error) {
                const msg =
                  error instanceof Error ? error.message : String(error);
                return {
                  success: false,
                  error: redactGitCredentials(msg, token),
                };
              } finally {
                if (executor && bundlePath) {
                  try {
                    await executor.exec(
                      `rm -f ${shellQuote(bundlePath)}; rmdir ${shellQuote(path.posix.dirname(bundlePath))} 2>/dev/null || true`,
                      { timeout: 10_000, cwd: null },
                    );
                  } catch {
                    // Best-effort cleanup of bundle artifact in session workspace.
                  }
                }
              }
            },
          },
        }
      : {}),
  };
}

/**
 * Sandbox tools type for TypeScript.
 */
export type SandboxTools = ReturnType<typeof createSandboxTools>;

/**
 * Get sandbox tools for a user, or an empty object when the sandbox is not
 * configured (so callers can spread the result unconditionally).
 */
export function getSandboxTools(
  userId: string | undefined,
  options: SandboxToolOptions = {},
): Partial<SandboxTools> {
  if (!userId || !isSandboxTrustAllowed()) {
    return {};
  }
  try {
    return createSandboxTools(userId, options);
  } catch (error) {
    // Misconfiguration (bad key, etc.) must not take down support answers.
    console.error("[sandbox] Sandbox tools unavailable:", error);
    return {};
  }
}
