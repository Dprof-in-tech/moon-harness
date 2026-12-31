/**
 * SSH executor for sandbox VM - executes commands and file operations via SSH.
 */

import path from "path";
import { Client, ConnectConfig, SFTPWrapper } from "ssh2";
import {
  validateCommand,
  validatePath,
  validateEnvName,
  sanitizeCommandForLog,
  shellQuote,
} from "./safety";
import { getSandboxSshUsername, getMaxCommandTimeoutMs } from "./config";

/** Wrap a remote shell command with GNU timeout so the process group is killed reliably. */
export function wrapRemoteCommandWithTimeout(
  command: string,
  timeoutMs: number,
): string {
  if (timeoutMs <= 0) return command;
  // Ubuntu 22.04 sandbox images ship GNU coreutils timeout(1) with --foreground.
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  return `timeout --foreground ${timeoutSec}s sh -c ${shellQuote(command)}`;
}

export interface SSHExecutorConfig {
  host: string;
  port: number;
  username: string;
  privateKey: string;
  workspacePath: string;
  defaultTimeout?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** Process exit code; -1 when the process was killed by a signal or the code is unknown. */
  exitCode: number;
  signal?: string;
  /** True when stdout/stderr were cut at MAX_OUTPUT_CHARS. */
  truncated?: boolean;
}

export interface ExecOptions {
  timeout?: number;
  /**
   * Working directory. Defaults to the session workspace; `null` runs the
   * command with no `cd` at all (internal probes that run before the
   * workspace exists).
   */
  cwd?: string | null;
  env?: Record<string, string>;
  /** Code-authored commands (seed materialize/cleanup) — not model input. */
  internal?: boolean;
  /** @deprecated use `internal` */
  allowDangerous?: boolean;
  stream?: (data: string, stream: "stdout" | "stderr") => void;
}

/** Cap on captured output per stream, so a chatty command can't blow up memory or the prompt. */
const MAX_OUTPUT_CHARS = 200_000;

/** Written by the VM startup script once tooling is installed (see providers/gcp.ts). */
export const PROVISIONED_MARKER = "/var/lib/sandbox-provisioned";

/** World-readable log the startup script tees its output to. */
export const PROVISION_LOG = "/var/log/sandbox-provision.log";

/** Package install on a fresh e2-medium typically takes 3-6 minutes. */
const PROVISION_WINDOW_MS = 10 * 60_000;

/** Default deadline for SFTP read/write/stat of large binary artifacts. */
export function sftpTransferTimeoutMs(): number {
  return getMaxCommandTimeoutMs();
}

/** Race an SFTP operation against a deadline; onTimeout aborts in-flight work (e.g. sftp.end()). */
export async function withSftpDeadline<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error(`SFTP ${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const CONNECT_RETRY_WINDOW_MS = 120_000;
const CONNECT_RETRY_DELAY_MS = 5_000;

/**
 * SSH executor for running commands on the sandbox VM.
 */
export class SSHExecutor {
  private config: SSHExecutorConfig;
  private client: Client | null = null;
  private connected = false;
  private connecting: Promise<void> | null = null;
  /** Session workspace root only — stable for the VM lifetime. */
  private resolvedWorkspacePath: string | null = null;

  constructor(config: SSHExecutorConfig) {
    this.config = {
      defaultTimeout: 30_000,
      ...config,
    };
  }

  /**
   * Connect to the SSH server. Concurrent callers share one attempt.
   */
  async connect(): Promise<void> {
    if (this.connected && this.client) {
      return;
    }
    if (this.connecting) {
      return this.connecting;
    }

    this.connecting = this.connectOnce().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /**
   * Connect, retrying while the VM's sshd is still coming up.
   * A brand-new VM reports RUNNING well before sshd accepts connections and
   * before the guest agent has installed the authorized key.
   */
  async connectWithRetry(
    windowMs = CONNECT_RETRY_WINDOW_MS,
    delayMs = CONNECT_RETRY_DELAY_MS,
  ): Promise<void> {
    const deadline = Date.now() + windowMs;
    let lastError: unknown;

    while (Date.now() < deadline) {
      try {
        await this.connect();
        return;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw new Error(
      `SSH to ${this.config.host} not ready after ${windowMs}ms: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  private connectOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      this.client = client;

      const connectConfig: ConnectConfig = {
        host: this.config.host,
        port: this.config.port,
        username: this.config.username,
        privateKey: this.config.privateKey,
        readyTimeout: 10_000,
        keepaliveInterval: 10_000,
        keepaliveCountMax: 3,
      };

      client.on("ready", () => {
        this.connected = true;
        resolve();
      });

      client.on("error", (err) => {
        this.connected = false;
        if (this.client === client) this.client = null;
        reject(err);
      });

      client.on("close", () => {
        this.connected = false;
        if (this.client === client) this.client = null;
      });

      client.connect(connectConfig);
    });
  }

  /**
   * Disconnect from the SSH server.
   */
  disconnect(): void {
    if (this.client) {
      this.client.end();
      this.client = null;
      this.connected = false;
    }
  }

  private async ensureConnected(): Promise<Client> {
    if (!this.connected || !this.client) {
      await this.connect();
    }
    if (!this.client) {
      throw new Error("SSH client not connected");
    }
    return this.client;
  }

  /**
   * Execute a command on the remote VM.
   */
  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    // Validate command
    const validation = validateCommand(command, {
      internal: options.internal ?? options.allowDangerous,
    });

    if (!validation.allowed) {
      throw new Error(`Command blocked by safety rules: ${validation.reason}`);
    }

    // Build command with environment and working directory
    let fullCommand = command;

    if (options.env && Object.keys(options.env).length > 0) {
      const envVars = Object.entries(options.env).map(([key, value]) => {
        const nameCheck = validateEnvName(key);
        if (!nameCheck.valid) {
          throw new Error(nameCheck.reason);
        }
        return `${key}=${shellQuote(value)}`;
      });
      // `env` (not inline assignment) so the values also apply when the
      // command is a shell construct rather than a single program.
      fullCommand = `env ${envVars.join(" ")} sh -c ${shellQuote(fullCommand)}`;
    }

    // Always run inside the session workspace (the same root relative paths
    // resolve against for read/write/list), so `sandbox_write hello.js` then
    // `sandbox_exec node hello.js` line up. Explicit cwd must stay inside it.
    if (options.cwd !== null) {
      const cwd = options.cwd
        ? await this.workspacePathFor(options.cwd, "working directory")
        : this.config.workspacePath;
      fullCommand = `cd ${shellQuote(cwd)} && ${fullCommand}`;
    }

    const timeout = options.timeout || this.config.defaultTimeout || 30_000;
    const remoteCommand =
      timeout > 0
        ? wrapRemoteCommandWithTimeout(fullCommand, timeout)
        : fullCommand;

    // Log sanitized command
    console.log(`[SSH] Executing: ${sanitizeCommandForLog(remoteCommand)}`);

    const client = await this.ensureConnected();

    return new Promise((resolve, reject) => {
      client.exec(remoteCommand, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }

        let stdout = "";
        let stderr = "";
        let truncated = false;
        let settled = false;
        let timeoutHandle: NodeJS.Timeout | null = null;

        const append = (current: string, chunk: string): string => {
          if (current.length >= MAX_OUTPUT_CHARS) {
            truncated = true;
            return current;
          }
          const next = current + chunk;
          if (next.length > MAX_OUTPUT_CHARS) {
            truncated = true;
            return next.slice(0, MAX_OUTPUT_CHARS);
          }
          return next;
        };

        if (timeout > 0) {
          // GNU timeout kills the remote process group; this timer is a safety
          // net if the channel hangs after timeout(1) (e.g. very old coreutils).
          const safetyMs = timeout + 5_000;
          timeoutHandle = setTimeout(() => {
            if (settled) return;
            settled = true;
            stream.close();
            reject(new Error(`Command timed out after ${timeout}ms`));
          }, safetyMs);
        }

        stream.on("close", (code: number | null, signal: string | null) => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
          }
          if (settled) return;
          settled = true;

          resolve({
            stdout,
            stderr,
            exitCode: typeof code === "number" ? code : -1,
            signal: signal || undefined,
            truncated: truncated || undefined,
          });
        });

        stream.on("data", (data: Buffer) => {
          const text = data.toString();
          stdout = append(stdout, text);
          options.stream?.(text, "stdout");
        });

        stream.stderr.on("data", (data: Buffer) => {
          const text = data.toString();
          stderr = append(stderr, text);
          options.stream?.(text, "stderr");
        });
      });
    });
  }

  /**
   * Open an SFTP channel, run `fn`, and always close the channel afterwards.
   */
  private async withSftp<T>(fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    const client = await this.ensureConnected();

    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
    });

    try {
      return await fn(sftp);
    } finally {
      sftp.end();
    }
  }

  /**
   * Resolve a path and require it to be inside the session workspace.
   * Sessions are confined to /workspace/sessions/<id>; relative paths
   * resolve against it and absolute paths must stay within it.
   *
   * Returns the symlink-resolved path when available so SFTP uses the same
   * path that was validated (avoids TOCTOU swap after check).
   */
  private async workspacePathFor(
    filePath: string,
    what: string,
  ): Promise<string> {
    const fullPath = this.resolvePath(filePath);
    let symlinkResolvedPath: string | undefined;
    try {
      symlinkResolvedPath = await this.resolveVmSymlinkPath(fullPath);
    } catch (err) {
      throw new Error(
        `Invalid ${what}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const resolvedWorkspace = await this.getResolvedWorkspacePath();
    const pathForValidation = symlinkResolvedPath ?? fullPath;

    const validation = validatePath(pathForValidation, resolvedWorkspace);
    if (!validation.valid) {
      throw new Error(`Invalid ${what}: ${validation.reason}`);
    }
    return symlinkResolvedPath ?? fullPath;
  }

  private async getResolvedWorkspacePath(): Promise<string> {
    // Workspace root is memoized; per-file readlink results are not — the model
    // can rewrite paths (e.g. ln -sf) between tool calls.
    if (this.resolvedWorkspacePath) {
      return this.resolvedWorkspacePath;
    }

    const resolved = await this.resolveVmSymlinkPath(this.config.workspacePath);
    if (resolved) {
      this.resolvedWorkspacePath = resolved;
      return resolved;
    }

    const exists = await this.pathExistsOnVm(this.config.workspacePath);
    if (exists) {
      throw new Error(
        "Invalid workspace: unable to resolve symlinks for session workspace",
      );
    }

    this.resolvedWorkspacePath = this.config.workspacePath;
    return this.config.workspacePath;
  }

  private async resolveVmSymlinkPath(
    fullPath: string,
  ): Promise<string | undefined> {
    let readlinkFailed = false;
    let resolved: string | undefined;
    try {
      // cwd: null — must not cd into workspace or exec ↔ workspacePathFor recurses.
      const result = await this.exec(`readlink -f ${shellQuote(fullPath)}`, {
        cwd: null,
        timeout: 5_000,
        internal: true,
      });
      if (result.exitCode === 0) {
        const trimmed = result.stdout.trim();
        if (trimmed) resolved = trimmed;
      } else {
        readlinkFailed = true;
      }
    } catch {
      readlinkFailed = true;
    }

    if (resolved) {
      return resolved;
    }

    if (readlinkFailed) {
      const exists = await this.pathExistsOnVm(fullPath);
      if (exists) {
        throw new Error("unable to resolve symlinks for existing path");
      }

      // GNU readlink -f: resolve existing parent, keep basename for new paths.
      const parentPath = path.posix.dirname(fullPath);
      const baseName = path.posix.basename(fullPath);
      if (parentPath && baseName && parentPath !== "/" && parentPath !== ".") {
        const parentResolved = await this.resolveVmSymlinkPath(parentPath);
        if (parentResolved) {
          return path.posix.join(parentResolved, baseName);
        }
      }
    }

    return undefined;
  }

  private async pathExistsOnVm(fullPath: string): Promise<boolean> {
    try {
      // cwd: null — internal probe; must not recurse through workspacePathFor.
      const result = await this.exec(`test -e ${shellQuote(fullPath)}`, {
        cwd: null,
        timeout: 5_000,
        internal: true,
      });
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Remote file size (SFTP stat) for bundle size checks before download.
   */
  async statFile(
    filePath: string,
    timeoutMs = sftpTransferTimeoutMs(),
  ): Promise<{ size: number }> {
    const fullPath = await this.workspacePathFor(filePath, "file path");

    return this.withSftp((sftp) =>
      withSftpDeadline(
        () =>
          new Promise<{ size: number }>((resolve, reject) => {
            sftp.stat(fullPath, (err, stats) => {
              if (err) {
                reject(err);
                return;
              }
              resolve({ size: stats.size });
            });
          }),
        timeoutMs,
        "stat",
        () => sftp.end(),
      ),
    );
  }

  /**
   * Read a binary file from the remote VM (e.g. git bundle artifacts).
   */
  async readFileBytes(
    filePath: string,
    timeoutMs = sftpTransferTimeoutMs(),
  ): Promise<Buffer> {
    const fullPath = await this.workspacePathFor(filePath, "file path");
    console.log(`[SSH] Reading binary file: ${fullPath}`);

    return this.withSftp((sftp) =>
      withSftpDeadline(
        () =>
          new Promise<Buffer>((resolve, reject) => {
            sftp.readFile(fullPath, (err, data) => {
              if (err) {
                reject(err);
                return;
              }
              resolve(Buffer.isBuffer(data) ? data : Buffer.from(data));
            });
          }),
        timeoutMs,
        "read",
        () => sftp.end(),
      ),
    );
  }

  /**
   * Read a file from the remote VM.
   */
  async readFile(filePath: string): Promise<string> {
    const fullPath = await this.workspacePathFor(filePath, "file path");
    console.log(`[SSH] Reading file: ${fullPath}`);

    return this.withSftp(
      (sftp) =>
        new Promise<string>((resolve, reject) => {
          sftp.readFile(fullPath, "utf8", (err, data) => {
            if (err) {
              reject(err);
              return;
            }
            resolve(data.toString());
          });
        }),
    );
  }

  /**
   * Write a binary file to the remote VM.
   */
  async writeFileBytes(
    filePath: string,
    content: Buffer,
    timeoutMs = sftpTransferTimeoutMs(),
  ): Promise<void> {
    const fullPath = await this.workspacePathFor(filePath, "file path");
    console.log(`[SSH] Writing binary file: ${fullPath}`);

    return this.withSftp((sftp) =>
      withSftpDeadline(
        () =>
          new Promise<void>((resolve, reject) => {
            sftp.writeFile(fullPath, content, (err) =>
              err ? reject(err) : resolve(),
            );
          }),
        timeoutMs,
        "write",
        () => sftp.end(),
      ),
    );
  }

  /**
   * Write a file to the remote VM.
   */
  async writeFile(filePath: string, content: string): Promise<void> {
    const fullPath = await this.workspacePathFor(filePath, "file path");
    console.log(`[SSH] Writing file: ${fullPath}`);

    return this.withSftp(
      (sftp) =>
        new Promise<void>((resolve, reject) => {
          sftp.writeFile(fullPath, content, (err) =>
            err ? reject(err) : resolve(),
          );
        }),
    );
  }

  /**
   * List files in a directory on the remote VM.
   */
  async listFiles(
    dirPath: string,
  ): Promise<Array<{ name: string; isDirectory: boolean; size: number }>> {
    const fullPath = await this.workspacePathFor(dirPath, "directory path");
    console.log(`[SSH] Listing directory: ${fullPath}`);

    return this.withSftp(
      (sftp) =>
        new Promise((resolve, reject) => {
          sftp.readdir(fullPath, (err, list) => {
            if (err) {
              reject(err);
              return;
            }
            resolve(
              list.map((item) => ({
                name: item.filename,
                isDirectory: item.attrs.isDirectory(),
                size: item.attrs.size,
              })),
            );
          });
        }),
    );
  }

  /**
   * Wait until the workspace root exists and is writable by the SSH user.
   * On a fresh VM the startup script that creates it runs after sshd is up.
   */
  async waitForWorkspaceReady(
    windowMs = CONNECT_RETRY_WINDOW_MS,
    delayMs = CONNECT_RETRY_DELAY_MS,
  ): Promise<void> {
    // Parent of the per-session dir, e.g. /workspace/sessions
    const root = this.config.workspacePath.replace(/\/[^/]+\/?$/, "") || "/";
    const deadline = Date.now() + windowMs;

    while (Date.now() < deadline) {
      const result = await this.exec(
        `test -d ${shellQuote(root)} && test -w ${shellQuote(root)}`,
        {
          timeout: 5_000,
          cwd: null,
        },
      );
      if (result.exitCode === 0) return;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    throw new Error(
      `Workspace root ${root} not ready (missing or not writable) after ${windowMs}ms`,
    );
  }

  /**
   * True once the VM startup script has finished installing tooling
   * (Docker, Node, Go, Python). The workspace is usable before this.
   */
  async isProvisioned(): Promise<boolean> {
    try {
      const result = await this.exec(
        `test -f ${shellQuote(PROVISIONED_MARKER)}`,
        { timeout: 5_000, cwd: null },
      );
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Wait until the startup script has finished provisioning tooling,
   * streaming the provisioning log as it is written. Resolves once the
   * marker file exists; rejects on timeout. Disconnects afterwards so group
   * changes (docker) apply to the next SSH session.
   */
  async waitForProvisioned(
    options: { timeout?: number; stream?: ExecOptions["stream"] } = {},
  ): Promise<void> {
    const timeout = options.timeout ?? PROVISION_WINDOW_MS;

    // Fast path - already done, nothing to tail.
    if (await this.isProvisioned()) {
      this.disconnect();
      return;
    }

    // Follow the log (from the top, so the caller sees what already ran)
    // until the marker appears, then stop the tail and exit 0.
    const script = [
      `touch ${shellQuote(PROVISION_LOG)} 2>/dev/null || true`,
      `tail -n +1 -F ${shellQuote(PROVISION_LOG)} 2>/dev/null & TAIL_PID=$!`,
      `while [ ! -f ${shellQuote(PROVISIONED_MARKER)} ]; do sleep 2; done`,
      `sleep 1; kill "$TAIL_PID" 2>/dev/null; wait "$TAIL_PID" 2>/dev/null; exit 0`,
    ].join("; ");

    const result = await this.exec(`sh -c ${shellQuote(script)}`, {
      timeout,
      cwd: null,
      stream: options.stream,
    });
    this.disconnect();

    if (result.exitCode !== 0) {
      throw new Error(`Provisioning wait exited with code ${result.exitCode}`);
    }
  }

  /**
   * Check if a file exists on the remote VM.
   */
  async fileExists(filePath: string): Promise<boolean> {
    const fullPath = await this.workspacePathFor(filePath, "file path");

    try {
      const result = await this.exec(`test -e ${shellQuote(fullPath)}`, {
        timeout: 5_000,
        cwd: null,
      });
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Create a directory on the remote VM.
   */
  async mkdir(dirPath: string, recursive = true): Promise<void> {
    const fullPath = await this.workspacePathFor(dirPath, "directory path");
    const flags = recursive ? "-p " : "";
    const result = await this.exec(`mkdir ${flags}${shellQuote(fullPath)}`, {
      timeout: 5_000,
      cwd: null,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `mkdir ${fullPath} failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
      );
    }
  }

  /**
   * Resolve a relative path to an absolute path within the workspace.
   */
  private resolvePath(filePath: string): string {
    if (filePath.startsWith("/")) {
      return filePath;
    }
    return `${this.config.workspacePath}/${filePath}`;
  }
}

/**
 * Create an SSH executor for a sandbox session.
 */
export function createSSHExecutor(
  host: string,
  sessionId: string,
  privateKey: string,
): SSHExecutor {
  return new SSHExecutor({
    host,
    port: 22,
    username: getSandboxSshUsername(),
    privateKey,
    workspacePath: `/workspace/sessions/${sessionId}`,
    defaultTimeout: 30_000,
  });
}
