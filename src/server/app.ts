/**
 * HTTP surface of the harness as a Hono app.
 *
 * `createApp().fetch` is a standard `(Request) => Promise<Response>`, so it
 * runs standalone (see serve.ts) or mounts inside any host that speaks the
 * Fetch API (Hono, Next.js route handlers, Bun, Deno, Workers-style runtimes
 * with Node compatibility, Express via an adapter).
 */

import { Hono } from "hono";
import { runWithRequest } from "@/lib/auth/request-context";
import * as alertsRun from "@/server/routes/alerts-run";
import * as caseNote from "@/server/routes/case-note";
import * as chat from "@/server/routes/chat";
import * as chatSessions from "@/server/routes/chat-sessions";
import * as health from "@/server/routes/health";
import * as mcp from "@/server/routes/mcp";
import * as skills from "@/server/routes/skills";
import * as skill from "@/server/routes/skill";
import * as skillActivate from "@/server/routes/skill-activate";
import * as webhooksGithub from "@/server/routes/webhooks-github";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

type RouteHandler = (
  request: Request,
  // Each route declares its own params shape.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: { params: Promise<any> },
) => Response | Promise<Response>;

type RouteModule = Partial<Record<Method, RouteHandler>>;

const ROUTES: Array<[path: string, module: RouteModule]> = [
  ["/api/alerts/run", alertsRun],
  ["/api/chat", chat],
  ["/api/chat/sessions", chatSessions],
  ["/api/health", health],
  ["/api/mcp", mcp],
  ["/api/skills", skills],
  ["/api/webhooks/github", webhooksGithub],
  ["/api/case-notes/:id/:action", caseNote],
  ["/api/skills/:id", skill],
  ["/api/skills/:id/activate", skillActivate],
];

const METHODS: Method[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

export function createApp(): Hono {
  const app = new Hono();

  for (const [path, module] of ROUTES) {
    for (const method of METHODS) {
      const handler = module[method];
      if (!handler) continue;
      app.on(method, path, (c) =>
        runWithRequest(c.req.raw, () =>
          handler(c.req.raw, {
            params: Promise.resolve(c.req.param()),
          }),
        ),
      );
    }
  }

  // Liveness alias.
  app.get("/health", (c) => runWithRequest(c.req.raw, () => health.GET()));

  app.notFound((c) => c.json({ error: "Not found" }, 404));
  app.onError((err, c) => {
    console.error(`[http] ${c.req.method} ${c.req.path} failed:`, err);
    return c.json({ error: "Internal server error" }, 500);
  });

  return app;
}
