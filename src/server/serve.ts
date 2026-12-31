/**
 * Standalone entry point: bootstrap background services, then serve HTTP.
 *
 *   PORT (default 3000), HOSTNAME (default 0.0.0.0)
 */

import { serve } from "@hono/node-server";
import { bootstrap } from "@/bootstrap";
import { registerShutdownTask } from "@/lib/jobs/shutdown";
import { createApp } from "@/server/app";

async function main() {
  await bootstrap();

  const port = Number(process.env.PORT ?? 3000);
  const hostname = process.env.HOSTNAME ?? "0.0.0.0";
  const server = serve({ fetch: createApp().fetch, port, hostname }, (info) => {
    console.log(`[http] Listening on http://${info.address}:${info.port}`);
  });

  registerShutdownTask("http-server", async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
}

main().catch((error) => {
  console.error("[http] Failed to start:", error);
  process.exit(1);
});
