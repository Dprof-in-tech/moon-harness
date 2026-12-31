// BullMQ Queue instances for Moon
// Two queues:
//   moon-main-queue , general background tasks (sandbox cleanup)
//   moon:alerts     , scheduled alert checks and the weekly self-report
//
// Queues only issue regular (non-blocking) Redis commands, so they can all
// share the singleton connection. Workers must NOT share it, see worker.ts.

import { Queue } from "bullmq";
import { getRedis } from "./redis";
import { registerShutdownTask } from "./shutdown";

const isBuildPhase = process.env.npm_lifecycle_event === "build";

const DEFAULT_JOB_OPTIONS = {
  removeOnComplete: 100,
  removeOnFail: 50,
  attempts: 3,
  backoff: { type: "exponential", delay: 2000 },
};

// Get the shared Redis connection for all queues
// This prevents connection exhaustion by reusing a single connection
const getSharedRedisConnection = () => {
  const redis = getRedis();
  // Only attempt to connect at runtime, not during build
  if (!isBuildPhase && (redis.status === "wait" || redis.status === "close")) {
    redis.connect().catch(() => {
      // Connection errors are logged by redis.on('error')
    });
  }
  return redis;
};

// ── Queues ───────────────────────────────────────────────────────────
// Skip queue creation during build, no Redis available at build time

// BullMQ ≥5.7x forbids ":" in queue names. The historical names
// ("moon:reports" …) live on as a key prefix so all existing Redis data keeps
// working: prefix "bull:moon" + name "reports" produces the keys
// "bull:moon:reports:*", identical to the old default prefix "bull" + name
// "moon:reports". Workers must be created with the same prefix.
export const MOON_QUEUE_PREFIX = "bull:moon";

function createQueue(name: string, opts?: object): Queue {
  if (isBuildPhase) return null as unknown as Queue;
  return new Queue(name, {
    connection: getSharedRedisConnection(),
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
    ...opts,
  });
}

export const moonQueue = createQueue("moon-main-queue");

export const alertsQueue = createQueue("alerts", {
  prefix: MOON_QUEUE_PREFIX,
  defaultJobOptions: { ...DEFAULT_JOB_OPTIONS, attempts: 1 },
});

// ── Shutdown ─────────────────────────────────────────────────────────

if (!isBuildPhase) {
  registerShutdownTask("queues", async () => {
    console.log("Closing BullMQ queues...");
    await Promise.all([moonQueue.close(), alertsQueue.close()]);
  });
}
