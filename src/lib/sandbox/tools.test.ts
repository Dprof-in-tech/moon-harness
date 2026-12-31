import fs from "fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockReadFileBytes = vi.fn();
const mockWriteFileBytes = vi.fn();
const mockStatFile = vi.fn();
const mockMkdir = vi.fn();
const mockExec = vi.fn();
const mockGetOrCreateSession = vi.fn();
const mockGetExecutor = vi.fn();

vi.mock("./session-manager", () => ({
  createSessionManager: vi.fn(() => ({
    getOrCreateSession: mockGetOrCreateSession,
    getExecutor: mockGetExecutor,
  })),
}));

vi.mock("./config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./config")>();
  return {
    ...actual,
    isSandboxConfigured: () => true,
    isSandboxTrustAllowed: () => true,
    isSandboxFixLoopEnabled: () => true,
    isFixLoopTrustAllowed: () => true,
    getFixLoopTrustDenialReason: () => null,
    getSandboxTrustDenialReason: () => null,
    getSandboxGithubToken: () => "ghp_test_token_for_tests",
  };
});

const mockUpsertIncidentBundle = vi.fn();
const mockNotifySandboxDraftPr = vi.fn();
const mockStoreSandboxFixPrProvenance = vi.fn();

vi.mock("@/lib/memory", () => ({
  upsertIncidentBundle: (...args: unknown[]) =>
    mockUpsertIncidentBundle(...args),
}));

vi.mock("./fix-pr", () => ({
  notifySandboxDraftPr: (...args: unknown[]) =>
    mockNotifySandboxDraftPr(...args),
  storeSandboxFixPrProvenance: (...args: unknown[]) =>
    mockStoreSandboxFixPrProvenance(...args),
}));

vi.mock("@/lib/telemetry/track-server", () => ({
  track: vi.fn(),
}));

import * as sandboxTools from "./tools";
import {
  assertSeedBundleWithinSizeCap,
  buildSandboxGitBundleCommand,
  buildSandboxSeedRepoCommand,
  createOrGetDraftPullRequest,
  createSandboxTools,
  gitWithCredentials,
  isFixLoopRepoAllowed,
  parseFixLoopRepo,
  redactGitCredentials,
  sandboxDraftPrBundlePath,
  sandboxGitRemoteUrl,
  sandboxSeedBundlePath,
  sandboxSeedCheckoutTempPath,
  seedBundleCreateRefs,
  seedCacheBundlePath,
  seedCacheDir,
  writeCachedSeedBundle,
  SANDBOX_DRAFT_PR_BUNDLE_MAX_BYTES,
  SANDBOX_DRAFT_PR_BUNDLE_REL,
  SANDBOX_SEED_BUNDLE_MAX_BYTES,
  SANDBOX_SEED_CACHE_TTL_MS,
  validateFixLoopBranchName,
} from "./tools";
import { validateCommand } from "./safety";

const mockPushBranchFromSandboxBundle = vi.fn();
const mockCreateSeedRepoBundle = vi.fn();

const SESSION_WORKSPACE = "/workspace/sessions/session-abc";
const CHECKOUT_SUBDIR = `${SESSION_WORKSPACE}/moon`;

describe("parseFixLoopRepo", () => {
  it("parses owner/name", () => {
    expect(parseFixLoopRepo("acme/harness")).toEqual({
      owner: "acme",
      repo: "harness",
    });
  });

  it("rejects invalid shapes", () => {
    expect(parseFixLoopRepo("harness")).toBeNull();
    expect(parseFixLoopRepo("acme/harness/extra")).toBeNull();
  });
});

describe("isFixLoopRepoAllowed", () => {
  it("allows only repos in SANDBOX_FIX_LOOP_REPOS", () => {
    expect(isFixLoopRepoAllowed("acme", "harness")).toBe(true);
    expect(isFixLoopRepoAllowed("acme", "other")).toBe(false);
  });
});

describe("validateFixLoopBranchName", () => {
  it("accepts safe branch names", () => {
    expect(validateFixLoopBranchName("feat/fix-loop-7244").valid).toBe(true);
  });

  it("rejects unsafe branch names", () => {
    expect(validateFixLoopBranchName("-bad").valid).toBe(false);
    expect(validateFixLoopBranchName("a..b").valid).toBe(false);
    expect(validateFixLoopBranchName("feat/$(whoami)").valid).toBe(false);
    expect(validateFixLoopBranchName("a/".repeat(120)).valid).toBe(false);
  });
});

describe("redactGitCredentials", () => {
  it("strips token-bearing URL and raw token substrings", () => {
    const token = "ghp_super_secret_token_value";
    const raw = `fatal: https://x-access-token:${token}@github.com/acme/harness.git`;
    expect(redactGitCredentials(raw, token)).not.toContain(token);
    expect(redactGitCredentials(raw, token)).toContain("[REDACTED]");
  });
});

describe("buildSandboxGitBundleCommand", () => {
  it("creates and verifies a bundle without embedding credentials", () => {
    const cmd = buildSandboxGitBundleCommand({
      workspacePath: SESSION_WORKSPACE,
      base: "main",
    });

    expect(cmd).toContain("git bundle create");
    expect(cmd).toContain(SANDBOX_DRAFT_PR_BUNDLE_REL);
    expect(cmd).toContain("git bundle verify");
    expect(cmd).toContain("git status --porcelain");
    expect(cmd).toContain("git rev-parse --verify");
    expect(cmd).toContain("origin/main");
    expect(cmd).not.toMatch(/git fetch origin/);
    expect(cmd).not.toContain("x-access-token:");
    expect(cmd).not.toContain("GIT_ASKPASS");
  });

  it("uses an absolute bundle path when provided", () => {
    const bundlePath = sandboxDraftPrBundlePath(
      CHECKOUT_SUBDIR,
      SESSION_WORKSPACE,
    );
    const cmd = buildSandboxGitBundleCommand({
      workspacePath: CHECKOUT_SUBDIR,
      base: "main",
      bundlePath,
    });

    expect(cmd).toContain(bundlePath);
  });
});

describe("buildSandboxSeedRepoCommand", () => {
  const bundlePath = `${SESSION_WORKSPACE}/.moon-seed/acme-harness.bundle`;
  const destPath = `${SESSION_WORKSPACE}/moon`;
  const tempPath = sandboxSeedCheckoutTempPath(SESSION_WORKSPACE, "seed-id-1");

  it("clones to temp, mv on success, and cleans temp on failure", () => {
    const cmd = buildSandboxSeedRepoCommand({
      bundlePath,
      destPath,
      tempPath,
      remoteUrl: sandboxGitRemoteUrl("acme", "harness"),
      base: "main",
    });

    expect(cmd).toContain(`git clone -b 'main' '${bundlePath}' '${tempPath}'`);
    expect(cmd).toContain("git merge-base --is-ancestor");
    expect(cmd).toContain("git ls-files");
    expect(cmd).toContain(`mv '${tempPath}' '${destPath}'`);
    expect(cmd).toContain("|| { rm -rf");
    expect(cmd).not.toMatch(/git fetch origin/);
    expect(cmd).not.toContain("x-access-token:");
  });
});

describe("seedBundleCreateRefs", () => {
  it("includes HEAD, branch, and origin tracking ref for bundle create", () => {
    expect(seedBundleCreateRefs("main")).toEqual([
      "HEAD",
      "main",
      "origin/main",
    ]);
  });
});

describe("sandboxSeedCheckoutTempPath", () => {
  it("uses a unique temp path per seed id", () => {
    const a = sandboxSeedCheckoutTempPath(SESSION_WORKSPACE, "aaa");
    const b = sandboxSeedCheckoutTempPath(SESSION_WORKSPACE, "bbb");
    expect(a).toBe(`${SESSION_WORKSPACE}/.moon-seed/checkout-aaa.tmp`);
    expect(b).toBe(`${SESSION_WORKSPACE}/.moon-seed/checkout-bbb.tmp`);
    expect(a).not.toBe(b);
  });
});

describe("assertSeedBundleWithinSizeCap", () => {
  it("throws before a large bundle is read into memory", () => {
    expect(() =>
      assertSeedBundleWithinSizeCap(SANDBOX_SEED_BUNDLE_MAX_BYTES + 1),
    ).toThrow(/max size/i);
  });
});

describe("seedCacheBundlePath", () => {
  it("keys cache by repo/base without token material", () => {
    const cachePath = seedCacheBundlePath("acme", "harness", "main");
    expect(cachePath).toContain("acme-harness");
    expect(cachePath).toContain("seed.bundle");
    expect(cachePath).not.toContain("ghp_");
  });
});

describe("readCachedSeedBundle", () => {
  const headSha = "abc123def4567890abcdef1234567890abcdef12";
  const headSha2 = "def4567890abcdef1234567890abcdef12345678";

  it("returns cached bytes when TTL is valid", async () => {
    const cacheDir = seedCacheDir("acme", "harness", "main");
    const cachePath = seedCacheBundlePath("acme", "harness", "main");
    const bundle = Buffer.from("cached-seed-bundle");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(cachePath, Uint8Array.from(bundle));
    await fs.writeFile(
      `${cacheDir}/head.sha`,
      `${headSha} ${bundle.length}\n`,
      "utf8",
    );

    const cached = await sandboxTools.readCachedSeedBundle(
      "acme",
      "harness",
      "main",
      headSha,
    );

    expect(cached?.toString()).toBe("cached-seed-bundle");
    await fs.rm(cacheDir, { recursive: true, force: true });
  });

  it("returns null when cache entry is expired", async () => {
    const cacheDir = seedCacheDir("acme", "harness", "main");
    const cachePath = seedCacheBundlePath("acme", "harness", "main");
    const bundle = Buffer.from("stale");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(cachePath, Uint8Array.from(bundle));
    await fs.writeFile(
      `${cacheDir}/head.sha`,
      `${headSha} ${bundle.length}\n`,
      "utf8",
    );
    const staleTime = Date.now() - SANDBOX_SEED_CACHE_TTL_MS - 1_000;
    await fs.utimes(cachePath, staleTime / 1000, staleTime / 1000);

    const cached = await sandboxTools.readCachedSeedBundle(
      "acme",
      "harness",
      "main",
      headSha,
    );

    expect(cached).toBeNull();
    await fs.rm(cacheDir, { recursive: true, force: true });
  });

  it("returns null when head sha does not match", async () => {
    const cacheDir = seedCacheDir("acme", "harness", "main");
    const cachePath = seedCacheBundlePath("acme", "harness", "main");
    const bundle = Buffer.from("old-head");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(cachePath, Uint8Array.from(bundle));
    await fs.writeFile(
      `${cacheDir}/head.sha`,
      `${headSha} ${bundle.length}\n`,
      "utf8",
    );

    const cached = await sandboxTools.readCachedSeedBundle(
      "acme",
      "harness",
      "main",
      headSha2,
    );

    expect(cached).toBeNull();
    await fs.rm(cacheDir, { recursive: true, force: true });
  });

  it("returns null when head size does not match the bundle", async () => {
    const cacheDir = seedCacheDir("acme", "harness", "main");
    const cachePath = seedCacheBundlePath("acme", "harness", "main");
    const bundle = Buffer.from("mismatched-size");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(cachePath, Uint8Array.from(bundle));
    await fs.writeFile(
      `${cacheDir}/head.sha`,
      `${headSha} ${bundle.length + 1}\n`,
      "utf8",
    );

    const cached = await sandboxTools.readCachedSeedBundle(
      "acme",
      "harness",
      "main",
      headSha,
    );

    expect(cached).toBeNull();
    await fs.rm(cacheDir, { recursive: true, force: true });
  });
});

describe("writeCachedSeedBundle", () => {
  const headSha1 = "abc123def4567890abcdef1234567890abcdef12";
  const headSha2 = "def4567890abcdef1234567890abcdef12345678";

  it("writes via temp files and atomic rename", async () => {
    const cacheDir = seedCacheDir("acme", "harness", "main");
    const cachePath = seedCacheBundlePath("acme", "harness", "main");
    const headPath = `${cacheDir}/head.sha`;
    const tmpRoot = await fs.mkdtemp("/tmp/moon-seed-test-");
    const bundlePath = `${tmpRoot}/bundle`;
    await fs.writeFile(bundlePath, Uint8Array.from(Buffer.from("bundle-v1")));

    const renameSpy = vi.spyOn(fs, "rename");
    await writeCachedSeedBundle(
      "acme",
      "harness",
      "main",
      headSha1,
      bundlePath,
    );

    expect(renameSpy).toHaveBeenCalledWith(
      expect.stringMatching(/seed\.bundle\.[^/\\]+\.tmp$/),
      cachePath,
    );
    expect(renameSpy).toHaveBeenCalledWith(
      expect.stringMatching(/head\.sha\.[^/\\]+\.tmp$/),
      headPath,
    );
    renameSpy.mockRestore();

    const entries = await fs.readdir(cacheDir);
    expect(entries.sort()).toEqual(["head.sha", "seed.bundle"]);

    await fs.rm(cacheDir, { recursive: true, force: true });
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("overwrites the prior bundle when head advances", async () => {
    const cacheDir = seedCacheDir("acme", "harness", "main");
    const tmpRoot = await fs.mkdtemp("/tmp/moon-seed-test-");
    const bundle1 = `${tmpRoot}/bundle1`;
    const bundle2 = `${tmpRoot}/bundle2`;
    await fs.writeFile(bundle1, Uint8Array.from(Buffer.from("bundle-v1")));
    await fs.writeFile(bundle2, Uint8Array.from(Buffer.from("bundle-v2")));

    await writeCachedSeedBundle("acme", "harness", "main", headSha1, bundle1);
    await writeCachedSeedBundle("acme", "harness", "main", headSha2, bundle2);

    expect(
      await sandboxTools.readCachedSeedBundle(
        "acme",
        "harness",
        "main",
        headSha1,
      ),
    ).toBeNull();
    expect(
      (
        await sandboxTools.readCachedSeedBundle(
          "acme",
          "harness",
          "main",
          headSha2,
        )
      )?.toString(),
    ).toBe("bundle-v2");
    await expect(fs.readdir(cacheDir)).resolves.toEqual(
      expect.arrayContaining(["head.sha", "seed.bundle"]),
    );
    expect((await fs.readdir(cacheDir)).length).toBe(2);

    await fs.rm(cacheDir, { recursive: true, force: true });
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });
});

describe("sandboxSeedBundlePath", () => {
  it("places seed bundle under .moon-seed in the session workspace", () => {
    expect(sandboxSeedBundlePath(SESSION_WORKSPACE, "acme", "harness")).toBe(
      `${SESSION_WORKSPACE}/.moon-seed/acme-harness.bundle`,
    );
  });
});

describe("gitWithCredentials", () => {
  it("keeps token out of clone URL and git argv", () => {
    const token = "ghp_super_secret_token_value";
    const remote = sandboxGitRemoteUrl("acme", "harness");
    const { args, env } = gitWithCredentials(token, [
      "clone",
      "--branch",
      "main",
      "--single-branch",
      remote,
      "repo",
    ]);

    expect(JSON.stringify(args)).not.toContain(token);
    expect(JSON.stringify(args)).not.toContain("x-access-token:");
    expect(args).toContain(remote);
    expect(env.GH_TOKEN).toBe(token);
  });
});

describe("sandboxDraftPrBundlePath", () => {
  it("places the bundle under the checkout directory", () => {
    expect(sandboxDraftPrBundlePath(CHECKOUT_SUBDIR, SESSION_WORKSPACE)).toBe(
      `${CHECKOUT_SUBDIR}/.moon-draft-pr/bundle.bundle`,
    );
    expect(sandboxDraftPrBundlePath("harness", SESSION_WORKSPACE)).toBe(
      `${SESSION_WORKSPACE}/harness/.moon-draft-pr/bundle.bundle`,
    );
  });
});

describe("createOrGetDraftPullRequest", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("returns an existing open PR for the head branch", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { number: 42, html_url: "https://github.com/acme/harness/pull/42" },
      ],
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await createOrGetDraftPullRequest({
      token: "tok",
      owner: "acme",
      repo: "harness",
      title: "t",
      body: "b",
      head: "feat/test",
      base: "main",
    });

    expect(result).toEqual({
      url: "https://github.com/acme/harness/pull/42",
      number: 42,
      created: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("creates a draft PR when none exists", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => [] })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          number: 99,
          html_url: "https://github.com/acme/harness/pull/99",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await createOrGetDraftPullRequest({
      token: "tok",
      owner: "acme",
      repo: "harness",
      title: "Fix thing",
      body: "Details",
      head: "feat/fix",
      base: "main",
    });

    expect(result.created).toBe(true);
    expect(result.number).toBe(99);
    const createCall = fetchMock.mock.calls[1];
    expect(createCall[0]).toContain("/pulls");
    expect(JSON.parse(createCall[1].body as string).draft).toBe(true);
  });
});

describe("sandbox_seed_repo execute", () => {
  function seedTool() {
    const tool = createSandboxTools("user-1", {
      createSeedRepoBundle: mockCreateSeedRepoBundle,
    }).sandbox_seed_repo;
    if (!tool) throw new Error("sandbox_seed_repo not enabled");
    return tool;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    mockCreateSeedRepoBundle.mockReset();
    mockCreateSeedRepoBundle.mockResolvedValue(Buffer.from("seed-bundle"));
    mockGetOrCreateSession.mockResolvedValue({
      id: "session-abc",
      workspacePath: SESSION_WORKSPACE,
      userId: "user-1",
      vmName: "sandbox-session-abc",
      vmHost: "1.2.3.4",
      status: "running",
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    });
    mockGetExecutor.mockResolvedValue({
      readFileBytes: mockReadFileBytes,
      writeFileBytes: mockWriteFileBytes,
      statFile: mockStatFile,
      mkdir: mockMkdir,
      exec: mockExec,
    });
    mockMkdir.mockResolvedValue(undefined);
    mockWriteFileBytes.mockResolvedValue(undefined);
    mockExec.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  });

  it("host-bundles, SFTP-writes, and clones on VM without VM credentials", async () => {
    const result = await seedTool().execute({
      repo: "acme/harness",
      destPath: "harness",
      base: "main",
    });

    expect(result.success).toBe(true);
    expect(mockCreateSeedRepoBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "harness",
        base: "main",
      }),
    );
    expect(mockWriteFileBytes).toHaveBeenCalledWith(
      sandboxSeedBundlePath(SESSION_WORKSPACE, "acme", "harness"),
      expect.any(Buffer),
    );
    const seedCmd = mockExec.mock.calls[0]?.[0] as string;
    expect(seedCmd).toContain("git clone");
    expect(seedCmd).not.toMatch(/git fetch origin/);
    const cleanupCall = mockExec.mock.calls.find(([cmd]) =>
      String(cmd).includes("rm -f"),
    );
    expect(cleanupCall).toBeDefined();
  });

  it("runs materialize with internal because tool-authored cleanup uses rm -rf", async () => {
    const tempPath = sandboxSeedCheckoutTempPath(
      SESSION_WORKSPACE,
      "seed-id-1",
    );
    const seedCmd = buildSandboxSeedRepoCommand({
      bundlePath: sandboxSeedBundlePath(SESSION_WORKSPACE, "acme", "harness"),
      destPath: `${SESSION_WORKSPACE}/moon`,
      tempPath,
      remoteUrl: sandboxGitRemoteUrl("acme", "harness"),
      base: "main",
    });
    expect(validateCommand(seedCmd).allowed).toBe(false);
    expect(validateCommand(seedCmd, { internal: true }).allowed).toBe(true);

    await seedTool().execute({
      repo: "acme/harness",
      destPath: "harness",
      base: "main",
    });

    const materializeCall = mockExec.mock.calls[0];
    expect(materializeCall?.[1]).toEqual(
      expect.objectContaining({ internal: true }),
    );
    const tempCleanupCall = mockExec.mock.calls.find(
      ([cmd, opts]) =>
        String(cmd).includes("rm -rf") &&
        (opts as { internal?: boolean })?.internal === true,
    );
    expect(tempCleanupCall).toBeDefined();
  });

  it("rejects oversize seed bundles from createSeedRepoBundle", async () => {
    mockCreateSeedRepoBundle.mockRejectedValueOnce(
      new Error(
        `Seed bundle exceeds max size (${SANDBOX_SEED_BUNDLE_MAX_BYTES} bytes)`,
      ),
    );

    const result = await seedTool().execute({
      repo: "acme/harness",
      destPath: "harness",
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/max size/i);
    expect(mockWriteFileBytes).not.toHaveBeenCalled();
  });

  it("allows retry after failed materialize leaves dest unchanged", async () => {
    mockExec.mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "git rev-parse failed",
    });

    const first = await seedTool().execute({
      repo: "acme/harness",
      destPath: "harness",
    });
    expect(first.success).toBe(false);
    expect(first.error).toMatch(/retry is safe/i);

    mockExec.mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });
    const second = await seedTool().execute({
      repo: "acme/harness",
      destPath: "harness",
    });
    expect(second.success).toBe(true);
  });

  it("rejects destPath outside session workspace", async () => {
    const result = await seedTool().execute({
      repo: "acme/harness",
      destPath: "/etc/passwd",
    });

    expect(result.success).toBe(false);
    expect(mockCreateSeedRepoBundle).not.toHaveBeenCalled();
  });
});

describe("sandbox_draft_pr execute", () => {
  const draftPrParams = {
    repo: "acme/harness",
    branch: "feat/test-branch",
    title: "Test PR",
    body: "Body",
    workspacePath: SESSION_WORKSPACE,
  };

  function draftPrTool() {
    const tool = createSandboxTools("user-1", {
      pushBranchFromSandboxBundle: mockPushBranchFromSandboxBundle,
    }).sandbox_draft_pr;
    if (!tool) throw new Error("sandbox_draft_pr not enabled");
    return tool;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    mockNotifySandboxDraftPr.mockReset();
    mockNotifySandboxDraftPr.mockResolvedValue({ delivered: true });
    mockStoreSandboxFixPrProvenance.mockReset();
    mockStoreSandboxFixPrProvenance.mockResolvedValue(undefined);
    mockUpsertIncidentBundle.mockReset();
    mockUpsertIncidentBundle.mockResolvedValue(true);
    mockPushBranchFromSandboxBundle.mockReset();
    mockPushBranchFromSandboxBundle.mockResolvedValue(undefined);
    mockGetOrCreateSession.mockResolvedValue({
      id: "session-abc",
      workspacePath: SESSION_WORKSPACE,
      userId: "user-1",
      vmName: "sandbox-session-abc",
      vmHost: "1.2.3.4",
      status: "running",
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    });
    mockGetExecutor.mockResolvedValue({
      readFileBytes: mockReadFileBytes,
      writeFileBytes: mockWriteFileBytes,
      statFile: mockStatFile,
      mkdir: mockMkdir,
      exec: mockExec,
    });
    mockStatFile.mockResolvedValue({ size: 1024 });
    mockReadFileBytes.mockResolvedValue(Buffer.from("bundle-bytes"));
    mockExec.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  });

  it("bundles on VM, pulls via SFTP, pushes from server — no token on VM", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [],
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          number: 1,
          html_url: "https://github.com/acme/harness/pull/1",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await draftPrTool().execute(draftPrParams);

    expect(result.success).toBe(true);
    expect(mockExec).toHaveBeenCalled();
    const bundleCmd = mockExec.mock.calls[0]?.[0] as string;
    expect(bundleCmd).toContain("git bundle create");
    expect(bundleCmd).not.toContain("ghp_");
    expect(bundleCmd).not.toContain("GIT_ASKPASS");
    expect(mockReadFileBytes).toHaveBeenCalledWith(
      sandboxDraftPrBundlePath(SESSION_WORKSPACE, SESSION_WORKSPACE),
    );
    expect(mockPushBranchFromSandboxBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "harness",
        branch: "feat/test-branch",
        base: "main",
      }),
    );
  });

  it("reads bundle from checkout subdirectory, not session root", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => [] })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          number: 2,
          html_url: "https://github.com/acme/harness/pull/2",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await draftPrTool().execute({
      ...draftPrParams,
      workspacePath: CHECKOUT_SUBDIR,
    });

    expect(result.success).toBe(true);
    expect(mockReadFileBytes).toHaveBeenCalledWith(
      `${CHECKOUT_SUBDIR}/.moon-draft-pr/bundle.bundle`,
    );
    expect(mockReadFileBytes).not.toHaveBeenCalledWith(
      SANDBOX_DRAFT_PR_BUNDLE_REL,
    );
  });

  it("rejects workspacePath outside session workspace without bundling", async () => {
    const result = await draftPrTool().execute({
      ...draftPrParams,
      workspacePath: "/etc/passwd",
    });

    expect(result.success).toBe(false);
    expect(mockExec).not.toHaveBeenCalled();
    expect(mockReadFileBytes).not.toHaveBeenCalled();
    expect(mockPushBranchFromSandboxBundle).not.toHaveBeenCalled();
  });

  it("cleans up bundle artifact after bundle command failure", async () => {
    mockExec
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: "",
        stderr: "git bundle verify failed",
      })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });

    const result = await draftPrTool().execute(draftPrParams);

    expect(result.success).toBe(false);
    expect(mockReadFileBytes).not.toHaveBeenCalled();
    const cleanupCall = mockExec.mock.calls.find(([cmd]) =>
      String(cmd).includes("rm -f"),
    );
    expect(cleanupCall).toBeDefined();
  });

  it("cleans up bundle artifact after read failure", async () => {
    mockReadFileBytes.mockRejectedValueOnce(new Error("sftp failed"));

    const result = await draftPrTool().execute(draftPrParams);

    expect(result.success).toBe(false);
    const cleanupCall = mockExec.mock.calls.find(([cmd]) =>
      String(cmd).includes("rm -f"),
    );
    expect(cleanupCall).toBeDefined();
  });

  it("rejects oversize bundles before SFTP read", async () => {
    mockStatFile.mockResolvedValueOnce({
      size: SANDBOX_DRAFT_PR_BUNDLE_MAX_BYTES + 1,
    });

    const result = await draftPrTool().execute(draftPrParams);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/max size/i);
    expect(mockReadFileBytes).not.toHaveBeenCalled();
    const cleanupCall = mockExec.mock.calls.find(([cmd]) =>
      String(cmd).includes("rm -f"),
    );
    expect(cleanupCall).toBeDefined();
  });

  it("stores provenance before incident bundle and notify", async () => {
    const callOrder: string[] = [];
    mockStoreSandboxFixPrProvenance.mockImplementation(async () => {
      callOrder.push("storeProvenance");
    });
    mockUpsertIncidentBundle.mockImplementation(async () => {
      callOrder.push("upsertBundle");
      return true;
    });
    mockNotifySandboxDraftPr.mockImplementation(async () => {
      callOrder.push("notify");
      return { delivered: true };
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => [] })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          number: 7,
          html_url: "https://github.com/acme/harness/pull/7",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const tool = createSandboxTools("user-1", {
      sessionId: "chat-sess-order",
      pushBranchFromSandboxBundle: mockPushBranchFromSandboxBundle,
    }).sandbox_draft_pr;
    if (!tool) throw new Error("sandbox_draft_pr not enabled");

    const result = await tool.execute({
      ...draftPrParams,
      entityId: "550e8400-e29b-41d4-a716-446655440000",
    });

    expect(result.success).toBe(true);
    expect(callOrder).toEqual(["storeProvenance", "upsertBundle", "notify"]);
    expect(mockStoreSandboxFixPrProvenance).toHaveBeenCalledWith(
      expect.objectContaining({
        prUrl: "https://github.com/acme/harness/pull/7",
      }),
    );
  });

  it("returns success when provenance store throws", async () => {
    mockStoreSandboxFixPrProvenance.mockRejectedValue(new Error("redis down"));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => [] })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          number: 12,
          html_url: "https://github.com/acme/harness/pull/12",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await draftPrTool().execute(draftPrParams);

    expect(result.success).toBe(true);
    expect(result.prUrl).toBe("https://github.com/acme/harness/pull/12");
    expect(mockNotifySandboxDraftPr).toHaveBeenCalled();
  });

  it("notifies after successful draft PR", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => [] })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          number: 9,
          html_url: "https://github.com/acme/harness/pull/9",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const tool = createSandboxTools("user-1", {
      sessionId: "chat-sess-1",
      pushBranchFromSandboxBundle: mockPushBranchFromSandboxBundle,
    }).sandbox_draft_pr;
    if (!tool) throw new Error("sandbox_draft_pr not enabled");

    const result = await tool.execute({
      ...draftPrParams,
      entityId: "550e8400-e29b-41d4-a716-446655440000",
    });

    expect(result.success).toBe(true);
    expect(mockNotifySandboxDraftPr).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        chatSessionId: "chat-sess-1",
        entityId: "550e8400-e29b-41d4-a716-446655440000",
        prUrl: "https://github.com/acme/harness/pull/9",
        branch: "feat/test-branch",
        repo: "acme/harness",
      }),
    );
  });

  it("returns success when notify throws", async () => {
    mockNotifySandboxDraftPr.mockRejectedValue(
      new Error("unexpected notify throw"),
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => [] })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          number: 11,
          html_url: "https://github.com/acme/harness/pull/11",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await draftPrTool().execute(draftPrParams);

    expect(result.success).toBe(true);
    expect(result.prUrl).toBe("https://github.com/acme/harness/pull/11");
  });

  it("returns success when notify fails", async () => {
    mockNotifySandboxDraftPr.mockResolvedValue({
      delivered: false,
      reason: "webhook_failed",
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => [] })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          number: 10,
          html_url: "https://github.com/acme/harness/pull/10",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await draftPrTool().execute(draftPrParams);

    expect(result.success).toBe(true);
    expect(result.prUrl).toBe("https://github.com/acme/harness/pull/10");
  });

  it("refuses draft PR when fix-loop trust is denied", async () => {
    const config = await import("./config");
    const denialSpy = vi
      .spyOn(config, "getFixLoopTrustDenialReason")
      .mockReturnValue("Fix loop requires trust level L1 (configured: L0)");

    const result = await draftPrTool().execute(draftPrParams);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/trust level L1/i);
    expect(mockExec).not.toHaveBeenCalled();
    expect(mockPushBranchFromSandboxBundle).not.toHaveBeenCalled();

    denialSpy.mockRestore();
  });
});

describe("trust ladder (config)", () => {
  const envSnapshot = { ...process.env };

  afterEach(() => {
    process.env = { ...envSnapshot };
    vi.resetModules();
  });

  async function loadConfig() {
    return await vi.importActual<typeof import("./config")>("./config");
  }

  function setSandboxVmEnv() {
    process.env.GCP_PROJECT_ID = "test-project";
    process.env.GCP_SERVICE_ACCOUNT_KEY = "test-key";
    process.env.SANDBOX_SSH_PRIVATE_KEY =
      "-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----";
  }

  function clearTrustOverride() {
    delete process.env.MOON_TRUST_LEVEL;
  }

  it("derives L0 when sandbox VM env is missing", async () => {
    clearTrustOverride();
    delete process.env.GCP_PROJECT_ID;
    delete process.env.SANDBOX_FIX_LOOP_ENABLED;
    delete process.env.SANDBOX_GITHUB_TOKEN;
    const {
      deriveTrustLevelFromFlags,
      getSandboxTrustDenialReason,
      getFixLoopTrustDenialReason,
      isSandboxTrustAllowed,
    } = await loadConfig();
    expect(deriveTrustLevelFromFlags()).toBe(0);
    expect(isSandboxTrustAllowed()).toBe(false);
    expect(getSandboxTrustDenialReason()).toBe("Sandbox VM is not configured");
    expect(getSandboxTrustDenialReason()).not.toMatch(/trust level/i);
    expect(getFixLoopTrustDenialReason()).toBe("Sandbox VM is not configured");
  });

  it("derives L1 when sandbox is configured and override is unset", async () => {
    setSandboxVmEnv();
    clearTrustOverride();
    delete process.env.SANDBOX_FIX_LOOP_ENABLED;
    delete process.env.SANDBOX_GITHUB_TOKEN;
    const {
      deriveTrustLevelFromFlags,
      getEffectiveTrustLevel,
      isSandboxTrustAllowed,
      isFixLoopTrustAllowed,
    } = await loadConfig();
    expect(deriveTrustLevelFromFlags()).toBe(1);
    expect(getEffectiveTrustLevel()).toBe(1);
    expect(isSandboxTrustAllowed()).toBe(true);
    expect(isFixLoopTrustAllowed()).toBe(false);
  });

  it("allows fix loop when sandbox + fix-loop env and override unset", async () => {
    setSandboxVmEnv();
    clearTrustOverride();
    process.env.SANDBOX_FIX_LOOP_ENABLED = "true";
    process.env.SANDBOX_GITHUB_TOKEN = "ghp_test";
    const { isSandboxTrustAllowed, isFixLoopTrustAllowed } = await loadConfig();
    expect(isSandboxTrustAllowed()).toBe(true);
    expect(isFixLoopTrustAllowed()).toBe(true);
  });

  it("explicit L0 denies sandbox and fix-loop tools", async () => {
    setSandboxVmEnv();
    process.env.SANDBOX_FIX_LOOP_ENABLED = "true";
    process.env.SANDBOX_GITHUB_TOKEN = "ghp_test";
    process.env.MOON_TRUST_LEVEL = "L0";
    const {
      getEffectiveTrustLevel,
      getSandboxTrustDenialReason,
      getFixLoopTrustDenialReason,
      isSandboxTrustAllowed,
      isFixLoopTrustAllowed,
    } = await loadConfig();
    expect(getEffectiveTrustLevel()).toBe(0);
    expect(isSandboxTrustAllowed()).toBe(false);
    expect(isFixLoopTrustAllowed()).toBe(false);
    expect(getSandboxTrustDenialReason()).toMatch(
      /^Sandbox tools require trust level L1/,
    );
    expect(getFixLoopTrustDenialReason()).toMatch(
      /^Fix loop requires trust level L1/,
    );
    expect(getFixLoopTrustDenialReason()).not.toMatch(/^Sandbox tools/);
  });

  for (const invalid of ["LO", "L4", "level0", ""]) {
    it(`invalid MOON_TRUST_LEVEL="${invalid}" fails closed to L0`, async () => {
      setSandboxVmEnv();
      process.env.SANDBOX_FIX_LOOP_ENABLED = "true";
      process.env.SANDBOX_GITHUB_TOKEN = "ghp_test";
      process.env.MOON_TRUST_LEVEL = invalid;
      const {
        getEffectiveTrustLevel,
        isSandboxTrustAllowed,
        isFixLoopTrustAllowed,
      } = await loadConfig();
      expect(getEffectiveTrustLevel()).toBe(0);
      expect(isSandboxTrustAllowed()).toBe(false);
      expect(isFixLoopTrustAllowed()).toBe(false);
    });
  }

  it("configured L2 is monotonic — effective L1, fix loop allowed when env on", async () => {
    setSandboxVmEnv();
    process.env.SANDBOX_FIX_LOOP_ENABLED = "true";
    process.env.SANDBOX_GITHUB_TOKEN = "ghp_test";
    process.env.MOON_TRUST_LEVEL = "L2";
    const {
      getConfiguredTrustLevel,
      getEffectiveTrustLevel,
      isSandboxTrustAllowed,
      isFixLoopTrustAllowed,
      TRUST_LEVEL,
    } = await loadConfig();
    expect(getConfiguredTrustLevel()).toBe(TRUST_LEVEL.L2);
    expect(getEffectiveTrustLevel()).toBe(TRUST_LEVEL.L1);
    expect(isSandboxTrustAllowed()).toBe(true);
    expect(isFixLoopTrustAllowed()).toBe(true);
  });

  it("configured L3 caps effective trust at MAX_IMPLEMENTED_TRUST_LEVEL (L1)", async () => {
    setSandboxVmEnv();
    process.env.SANDBOX_FIX_LOOP_ENABLED = "true";
    process.env.SANDBOX_GITHUB_TOKEN = "ghp_test";
    process.env.MOON_TRUST_LEVEL = "L3";
    const {
      getConfiguredTrustLevel,
      getEffectiveTrustLevel,
      MAX_IMPLEMENTED_TRUST_LEVEL,
      TRUST_LEVEL,
    } = await loadConfig();
    expect(getConfiguredTrustLevel()).toBe(TRUST_LEVEL.L3);
    expect(getEffectiveTrustLevel()).toBe(MAX_IMPLEMENTED_TRUST_LEVEL);
  });
});

describe("getSandboxTools trust gating", () => {
  it("returns no tools when sandbox trust is denied", async () => {
    const config = await import("./config");
    vi.spyOn(config, "isSandboxTrustAllowed").mockReturnValue(false);
    const { getSandboxTools } = await import("./tools");
    expect(getSandboxTools("user-1")).toEqual({});
    vi.mocked(config.isSandboxTrustAllowed).mockRestore();
  });

  it("exposes sandbox_exec when sandbox trust is allowed", async () => {
    const config = await import("./config");
    vi.spyOn(config, "isSandboxTrustAllowed").mockReturnValue(true);
    const { getSandboxTools } = await import("./tools");
    expect(getSandboxTools("user-1")).toHaveProperty("sandbox_exec");
    vi.mocked(config.isSandboxTrustAllowed).mockRestore();
  });
});
