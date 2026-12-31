/**
 * Session manager for sandbox - tracks sandbox sessions and their VMs.
 *
 * Redis layout:
 *   sandbox:session:<sessionId>  → JSON SandboxSession
 *   sandbox:user:<userId>        → sessionId   (one active session per user)
 *   sandbox:sessions             → SET of sessionIds (index for list/cleanup)
 *   sandbox:lock:user:<userId>   → lock token   (cross-instance create serialization)
 */

import { randomUUID } from "crypto";
import { getRedis } from "@/lib/jobs/redis";
import { registerShutdownTask } from "@/lib/jobs/shutdown";
import { createVmProvider, type VmProvider } from "./vm-provider";
import { createSSHExecutor, SSHExecutor } from "./ssh-executor";
import {
  getIdleTimeoutMs,
  getMaxSessionDurationMs,
  getSandboxSshPrivateKey,
} from "./config";

export interface SandboxSession {
  id: string;
  userId: string;
  vmName: string;
  vmHost: string;
  status: "creating" | "running" | "stopped" | "error";
  createdAt: number;
  lastActivityAt: number;
  workspacePath: string;
}

export interface CreateSessionOptions {
  userId: string;
  useSpot?: boolean;
  labels?: Record<string, string>;
}

const SESSION_KEY_PREFIX = "sandbox:session:";
const USER_KEY_PREFIX = "sandbox:user:";
const SESSION_INDEX_KEY = "sandbox:sessions";
const USER_LOCK_PREFIX = "sandbox:lock:user:";

/** A session stuck in `creating` longer than this is considered dead. */
const CREATING_STALE_MS = 5 * 60_000;
/** Lock TTL while a VM is being created (must exceed worst-case provision time). */
const USER_LOCK_TTL_SEC = 900;

function sessionKey(sessionId: string): string {
  return `${SESSION_KEY_PREFIX}${sessionId}`;
}

function userKey(userId: string): string {
  return `${USER_KEY_PREFIX}${userId}`;
}

/**
 * Session manager for sandbox VMs.
 */
export class SessionManager {
  private vmManager: VmProvider;
  private sshKey: string;
  private executors: Map<string, SSHExecutor> = new Map();
  /** Per-user in-flight getOrCreate, so parallel tool calls share one VM. */
  private pending: Map<string, Promise<SandboxSession>> = new Map();

  constructor() {
    this.vmManager = createVmProvider();
    this.sshKey = getSandboxSshPrivateKey();
  }

  /**
   * Create a new sandbox session.
   */
  async createSession(options: CreateSessionOptions): Promise<SandboxSession> {
    const { userId, useSpot = true, labels = {} } = options;

    const sessionId = `session-${Date.now()}-${Math.random().toString(36).substring(7)}`;
    const vmName = `sandbox-${sessionId}`;

    console.log(`[Session] Creating session: ${sessionId} for user: ${userId}`);

    const session: SandboxSession = {
      id: sessionId,
      userId,
      vmName,
      vmHost: "",
      status: "creating",
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      workspacePath: `/workspace/sessions/${sessionId}`,
    };

    await this.saveSession(session);

    try {
      const vm = await this.vmManager.createVM({
        sessionId,
        useSpot,
        labels: { ...labels, user: userId },
      });

      const host = vm.publicIp;
      if (!host) {
        throw new Error("VM has no external IP address");
      }

      session.vmHost = host;
      session.status = "running";
      await this.saveSession(session);

      // sshd on a fresh VM lags RUNNING by a while - retry until it answers.
      // Then wait for the startup script to have created /workspace/sessions.
      const executor = await this.getExecutor(sessionId);
      await executor.connectWithRetry();
      await executor.waitForWorkspaceReady();
      await executor.mkdir(session.workspacePath, true);

      console.log(
        `[Session] Session created: ${sessionId} (VM: ${vmName}, Host: ${host})`,
      );

      return session;
    } catch (error) {
      session.status = "error";
      await this.saveSession(session);
      this.closeExecutor(sessionId);

      try {
        await this.vmManager.deleteVM(vmName);
      } catch (cleanupError) {
        console.error("[Session] Failed to clean up VM:", cleanupError);
      }

      // Don't leave the user pointing at a dead session.
      await this.removeSessionRecord(session);

      throw error;
    }
  }

  /**
   * Get an existing session.
   */
  async getSession(sessionId: string): Promise<SandboxSession | null> {
    const data = await getRedis().get(sessionKey(sessionId));
    return data ? (JSON.parse(data) as SandboxSession) : null;
  }

  /**
   * Get or create a session for a user.
   * Reuses the existing session if its VM is running (or can be restarted).
   * Concurrent calls for the same user share one in-flight operation on this
   * process; a Redis lock serializes create across instances.
   */
  async getOrCreateSession(userId: string): Promise<SandboxSession> {
    const inflight = this.pending.get(userId);
    if (inflight) return inflight;

    const promise = this.withUserLock(userId, () =>
      this.resolveSession(userId),
    ).finally(() => {
      this.pending.delete(userId);
    });
    this.pending.set(userId, promise);
    return promise;
  }

  /**
   * Acquire a per-user Redis lock so only one instance provisions a VM at a time.
   * If another instance holds the lock, poll until a session appears or the lock frees.
   */
  private async withUserLock(
    userId: string,
    fn: () => Promise<SandboxSession>,
  ): Promise<SandboxSession> {
    const redis = getRedis();
    const lockKey = `${USER_LOCK_PREFIX}${userId}`;
    const token = randomUUID();
    const deadline = Date.now() + CREATING_STALE_MS + 60_000;

    while (Date.now() < deadline) {
      const acquired = await redis.set(
        lockKey,
        token,
        "EX",
        USER_LOCK_TTL_SEC,
        "NX",
      );
      if (acquired === "OK") {
        try {
          return await fn();
        } finally {
          await this.releaseUserLock(lockKey, token);
        }
      }

      const session = await this.getUserSession(userId);
      if (session) {
        if (session.status === "running") {
          return session;
        }
        if (
          session.status === "creating" &&
          Date.now() - session.createdAt < CREATING_STALE_MS
        ) {
          const ready = await this.waitForSessionRunning(
            session.id,
            CREATING_STALE_MS,
          );
          if (ready) return ready;
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }

    throw new Error(
      "Timed out waiting for sandbox session (another instance may be provisioning)",
    );
  }

  private async releaseUserLock(lockKey: string, token: string): Promise<void> {
    const redis = getRedis();
    const script = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end`;
    await redis.eval(script, 1, lockKey, token);
  }

  private async resolveSession(userId: string): Promise<SandboxSession> {
    const existing = await this.getUserSession(userId);

    if (existing) {
      // Another process may still be provisioning this session.
      if (existing.status === "creating") {
        if (Date.now() - existing.createdAt < CREATING_STALE_MS) {
          const ready = await this.waitForSessionRunning(
            existing.id,
            CREATING_STALE_MS,
          );
          if (ready) return ready;
        }
        // Stale/failed creation - delete the orphan VM, then start over.
        await this.abandonSession(existing);
        return this.createSession({ userId });
      }

      const vm = await this.vmManager.getVM(existing.vmName);

      if (vm && vm.state === "running") {
        const host = vm.publicIp;
        if (host && host !== existing.vmHost) {
          existing.vmHost = host;
          this.closeExecutor(existing.id);
        }
        existing.status = "running";
        existing.lastActivityAt = Date.now();
        await this.saveSession(existing);
        return existing;
      }

      if (vm && vm.state === "stopped") {
        console.log(`[Session] Restarting stopped VM: ${existing.vmName}`);
        const started = await this.vmManager.startVM(existing.vmName);

        // Ephemeral external IPs change across stop/start.
        const host = started.publicIp;
        if (!host) {
          throw new Error("Restarted VM has no external IP address");
        }
        this.closeExecutor(existing.id);
        existing.vmHost = host;
        existing.status = "running";
        existing.lastActivityAt = Date.now();
        await this.saveSession(existing);

        const executor = await this.getExecutor(existing.id);
        await executor.connectWithRetry();
        return existing;
      }

      if (vm) {
        // Transitional state (STOPPING, PROVISIONING, ...) owned by someone else.
        throw new Error(
          `Sandbox VM ${existing.vmName} is ${vm.state}; try again in a moment`,
        );
      }

      // VM is gone (deleted out-of-band or preempted+deleted): drop the record.
      console.log(
        `[Session] VM ${existing.vmName} no longer exists; recreating session`,
      );
      await this.removeSessionRecord(existing);
    }

    return this.createSession({ userId });
  }

  private async waitForSessionRunning(
    sessionId: string,
    maxWait: number,
  ): Promise<SandboxSession | null> {
    const deadline = Date.now() + maxWait;
    while (Date.now() < deadline) {
      const session = await this.getSession(sessionId);
      if (!session || session.status === "error") return null;
      if (session.status === "running") return session;
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
    return null;
  }

  /**
   * Get the active session for a user.
   */
  async getUserSession(userId: string): Promise<SandboxSession | null> {
    const sessionId = await getRedis().get(userKey(userId));
    return sessionId ? this.getSession(sessionId) : null;
  }

  /**
   * Update session activity timestamp.
   */
  async updateActivity(sessionId: string): Promise<void> {
    const session = await this.getSession(sessionId);
    if (!session) return;

    session.lastActivityAt = Date.now();
    await this.saveSession(session);
  }

  /**
   * Stop a session (stops the VM but keeps the session record).
   */
  async stopSession(sessionId: string): Promise<void> {
    const session = await this.getSession(sessionId);
    if (!session) return;

    console.log(`[Session] Stopping session: ${sessionId}`);

    this.closeExecutor(sessionId);
    await this.vmManager.stopVM(session.vmName);

    session.status = "stopped";
    await this.saveSession(session);
  }

  /**
   * Delete a session (deletes the VM and session record).
   */
  async deleteSession(sessionId: string): Promise<void> {
    const session = await this.getSession(sessionId);
    if (!session) return;

    console.log(`[Session] Deleting session: ${sessionId}`);

    this.closeExecutor(sessionId);
    await this.vmManager.deleteVM(session.vmName);
    await this.removeSessionRecord(session);
  }

  /**
   * List every stored session (indexed via sandbox:sessions SET, not KEYS).
   */
  async listSessions(): Promise<SandboxSession[]> {
    const redis = getRedis();
    const sessionIds = await redis.smembers(SESSION_INDEX_KEY);
    if (!sessionIds.length) return [];

    const keys = sessionIds.map((id) => sessionKey(id));
    const values = await redis.mget(...keys);
    const sessions: SandboxSession[] = [];

    for (let i = 0; i < sessionIds.length; i++) {
      const raw = values[i];
      if (raw) {
        sessions.push(JSON.parse(raw) as SandboxSession);
        continue;
      }
      // Prune stale index entries when the session key was deleted out-of-band.
      await redis.srem(SESSION_INDEX_KEY, sessionIds[i]);
    }

    return sessions;
  }

  /**
   * List all sessions for a user.
   */
  async listUserSessions(userId: string): Promise<SandboxSession[]> {
    return (await this.listSessions()).filter((s) => s.userId === userId);
  }

  /**
   * Get an SSH executor for a session (cached per session for the process lifetime).
   */
  async getExecutor(sessionId: string): Promise<SSHExecutor> {
    let executor = this.executors.get(sessionId);

    if (!executor) {
      const session = await this.getSession(sessionId);
      if (!session) {
        throw new Error(`Session ${sessionId} not found`);
      }
      if (!session.vmHost) {
        throw new Error(`Session ${sessionId} has no VM host yet`);
      }

      executor = createSSHExecutor(session.vmHost, sessionId, this.sshKey);
      this.executors.set(sessionId, executor);
    }

    return executor;
  }

  /**
   * Close an SSH executor for a session.
   */
  private closeExecutor(sessionId: string): void {
    const executor = this.executors.get(sessionId);
    if (executor) {
      executor.disconnect();
      this.executors.delete(sessionId);
    }
  }

  /**
   * Close all SSH executors.
   */
  closeAll(): void {
    for (const executor of this.executors.values()) {
      executor.disconnect();
    }
    this.executors.clear();
  }

  /**
   * Save a session to Redis.
   */
  private async saveSession(session: SandboxSession): Promise<void> {
    const redis = getRedis();
    await redis
      .multi()
      .set(sessionKey(session.id), JSON.stringify(session))
      .set(userKey(session.userId), session.id)
      .sadd(SESSION_INDEX_KEY, session.id)
      .exec();
  }

  /**
   * Remove a session record; only clears the user pointer if it still points here.
   */
  private async removeSessionRecord(session: SandboxSession): Promise<void> {
    const redis = getRedis();
    await redis
      .multi()
      .del(sessionKey(session.id))
      .srem(SESSION_INDEX_KEY, session.id)
      .exec();
    const current = await redis.get(userKey(session.userId));
    if (current === session.id) {
      await redis.del(userKey(session.userId));
    }
  }

  /**
   * Drop a session and delete its VM (used for stale `creating` recovery).
   */
  private async abandonSession(session: SandboxSession): Promise<void> {
    this.closeExecutor(session.id);
    try {
      await this.vmManager.deleteVM(session.vmName);
    } catch (error) {
      console.error(
        `[Session] Failed to delete abandoned VM ${session.vmName}:`,
        error,
      );
    }
    await this.removeSessionRecord(session);
  }

  /**
   * Stop sessions idle for longer than SANDBOX_IDLE_TIMEOUT_MS.
   */
  async cleanupIdleSessions(): Promise<string[]> {
    const idleTimeout = getIdleTimeoutMs();
    const cleaned: string[] = [];

    for (const session of await this.listSessions()) {
      const idleTime = Date.now() - session.lastActivityAt;
      if (idleTime > idleTimeout && session.status === "running") {
        console.log(
          `[Session] Stopping idle session: ${session.id} (idle for ${Math.round(idleTime / 60_000)}min)`,
        );
        try {
          await this.stopSession(session.id);
          cleaned.push(session.id);
        } catch (error) {
          console.error(
            `[Session] Failed to stop idle session ${session.id}:`,
            error,
          );
        }
      }
    }

    return cleaned;
  }

  /**
   * Delete sessions older than SANDBOX_MAX_SESSION_DURATION_MS, plus sessions
   * whose creation never finished.
   */
  async cleanupExpiredSessions(): Promise<string[]> {
    const maxDuration = getMaxSessionDurationMs();
    const cleaned: string[] = [];

    for (const session of await this.listSessions()) {
      const age = Date.now() - session.createdAt;
      const stuckCreating =
        session.status === "creating" && age > CREATING_STALE_MS;
      const failed = session.status === "error";

      if (age > maxDuration || stuckCreating || failed) {
        console.log(
          `[Session] Deleting expired session: ${session.id} (age: ${Math.round(age / 3_600_000)}h, status: ${session.status})`,
        );
        try {
          await this.deleteSession(session.id);
          cleaned.push(session.id);
        } catch (error) {
          console.error(
            `[Session] Failed to delete session ${session.id}:`,
            error,
          );
        }
      }
    }

    return cleaned;
  }

  /**
   * Delete sandbox-labelled VMs that no session record refers to (e.g. Redis
   * was flushed, or a create failed between VM creation and cleanup). Skips
   * VMs younger than the creating-stale window since they may be mid-provision.
   */
  async cleanupOrphanVMs(): Promise<string[]> {
    const known = new Set((await this.listSessions()).map((s) => s.vmName));
    const cleaned: string[] = [];

    for (const vm of await this.vmManager.listSandboxVMs()) {
      if (known.has(vm.name)) continue;
      const age = Date.now() - new Date(vm.createdAt).getTime();
      if (age < CREATING_STALE_MS) continue;

      console.log(
        `[Session] Deleting orphan VM: ${vm.name} (state: ${vm.state})`,
      );
      try {
        await this.vmManager.deleteVM(vm.name);
        cleaned.push(vm.name);
      } catch (error) {
        console.error(
          `[Session] Failed to delete orphan VM ${vm.name}:`,
          error,
        );
      }
    }

    return cleaned;
  }
}

let singleton: SessionManager | null = null;

/**
 * Get the process-wide session manager (SSH connections are pooled on it).
 */
export function createSessionManager(): SessionManager {
  if (!singleton) {
    singleton = new SessionManager();
    registerShutdownTask("sandbox-ssh", () => singleton?.closeAll());
  }
  return singleton;
}
