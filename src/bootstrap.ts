/**
 * Process bootstrap: starts everything that runs beside request handling
 * (data-source pools, skills, BullMQ workers and schedules, LLM tracing). Call once per process, before serving traffic. Each part is
 * optional and skips itself when its configuration is missing.
 */

let started = false;

export async function bootstrap(): Promise<void> {
  if (started) return;
  started = true;

  console.log("[Moon] Initializing background services…");

  // Read-only pools for every configured SQL source in the domain pack
  try {
    const { initSources } = await import("./lib/sources/registry");
    initSources();
  } catch (error) {
    console.error("[Moon] Failed to initialise data sources:", error);
  }

  // Pre-load skill definitions from skills/ directory
  try {
    const { loadSkills } = await import("./lib/ai/skills");
    await loadSkills();
  } catch (error) {
    console.warn("[Moon] Failed to load skills:", error);
  }

  // BullMQ workers + schedules, run in background so the HTTP server
  // becomes ready immediately. If Redis is slow or unreachable, these
  // would otherwise hang forever (maxRetriesPerRequest: null) and block
  // every request (including /api/health) with a gateway timeout.
  (async () => {
    try {
      const [{ setupWorker }, { ensureAllSchedules }] = await Promise.all([
        import("./lib/jobs/worker"),
        import("./lib/jobs/repeatable"),
      ]);
      await setupWorker();
      await ensureAllSchedules();
      console.log("[Moon] BullMQ workers and schedules ready");
    } catch (error) {
      console.error("[Moon] Failed to initialize BullMQ:", error);
    }
  })();

  console.log("[Moon] All background services initialized");

  // Langfuse OTel, captures every AI SDK LLM call automatically.
  // Ships: input messages, output, token usage, latency, tool calls + results.
  // Skips silently when LANGFUSE_PUBLIC_KEY is not set (dev / CI without creds).
  if (process.env.LANGFUSE_PUBLIC_KEY) {
    try {
      const { NodeSDK } = await import("@opentelemetry/sdk-node");
      const { LangfuseSpanProcessor } = await import("@langfuse/otel");
      const sdk = new NodeSDK({
        spanProcessors: [new LangfuseSpanProcessor()],
      });
      sdk.start();
      console.log("[Moon] Langfuse OTel span processor registered");
    } catch (error) {
      console.error(
        "[Moon] Failed to register Langfuse span processor:",
        error,
      );
    }
  }
}
