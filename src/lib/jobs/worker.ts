// BullMQ Worker setup for Moon
// This module defines the job processors and handles background task execution
// The worker runs in the same process as the HTTP server for simplicity

import { Job, Worker } from "bullmq";
import type Redis from "ioredis";
import { MOON_QUEUE_PREFIX } from "./queue";
import { createRedisConnection } from "./redis";
import { processAlerts, processDecisionSelfReport } from "./handlers/alerts";
import { runSandboxCleanup } from "./handlers/sandbox-cleanup";
import { registerShutdownTask } from "./shutdown";

// Workers issue blocking Redis commands, so each one gets its OWN
// connection (sharing one across workers risks blocking-command deadlocks).
// Connections are tracked here and closed on shutdown.
const workerConnections: Redis[] = [];

const newWorkerConnection = (): Redis => {
  const connection = createRedisConnection();
  connection.on("error", (err) => {
    console.error("[worker] Redis connection error:", err.message);
  });
  workerConnections.push(connection);
  return connection;
};

// Job processor functions
// Each function handles a specific job type
type WorkerJob = Job<Record<string, unknown>>;

const jobProcessors: Record<string, (job: WorkerJob) => Promise<unknown>> = {
  // Sandbox cleanup job
  "sandbox:cleanup": async (job: WorkerJob) => {
    console.log(`[sandbox] Running cleanup job ${job.id}`);
    return runSandboxCleanup();
  },
};

// ── Worker instances ─────────────────────────────────────────────────

let worker: Worker | null = null;
let alertsWorker: Worker | null = null;

function attachWorkerLogs(w: Worker, tag: string) {
  w.on("completed", (job, result) => {
    console.log(`[${tag}] Completed job ${job.id} (${job.name}):`, result);
  });
  w.on("failed", (job, err) => {
    console.error(
      `[${tag}] Failed job ${job?.id ?? "unknown"} (${job?.name ?? "unknown"}):`,
      err.message,
    );
  });
  w.on("active", (job) => {
    console.log(`[${tag}] Started job ${job.id} (${job.name})`);
  });
}

// Setup function to initialize all BullMQ workers
// This should be called once when the application starts
export async function setupWorker() {
  if (worker) {
    console.log("Workers already initialized");
    return worker;
  }

  console.log("Initializing BullMQ workers…");

  // ── moon-main-queue worker ──
  worker = new Worker(
    "moon-main-queue",
    async (job) => {
      const processor = jobProcessors[job.name as keyof typeof jobProcessors];
      if (!processor) throw new Error(`Unknown job type: ${job.name}`);
      console.log(`[main] Processing job ${job.id} of type ${job.name}`);
      return await processor(job as WorkerJob);
    },
    {
      connection: newWorkerConnection(),
      concurrency: 5,
      limiter: { max: 10, duration: 1000 },
    },
  );
  attachWorkerLogs(worker, "main");

  // ── alerts worker (keys: bull:moon:alerts:*) ──
  alertsWorker = new Worker(
    "alerts",
    async (job) => {
      console.log(`[alerts] Processing job ${job.id} (${job.name})`);
      if (job.name === "run-decision-self-report") {
        return processDecisionSelfReport(
          String(job.id ?? "unknown"),
          job.data as import("@/types").DecisionSelfReportJobData,
        );
      }
      return processAlerts(
        String(job.id ?? "unknown"),
        job.data as import("@/types").AlertJobData,
      );
    },
    {
      connection: newWorkerConnection(),
      concurrency: 1,
      prefix: MOON_QUEUE_PREFIX,
    },
  );
  attachWorkerLogs(alertsWorker, "alerts");

  registerShutdownTask("worker", async () => {
    console.log("Shutting down BullMQ workers…");
    await Promise.all([
      worker?.close().then(() => {
        worker = null;
      }),
      alertsWorker?.close().then(() => {
        alertsWorker = null;
      }),
    ]);
    await Promise.all(
      workerConnections.splice(0).map((connection) =>
        connection.quit().catch(() => {
          connection.disconnect();
        }),
      ),
    );
  });

  console.log("BullMQ workers initialized and ready");
  return worker;
}

export function getWorker() {
  return worker;
}
