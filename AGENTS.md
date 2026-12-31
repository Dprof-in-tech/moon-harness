# Agent guidelines

## What this is

A framework-agnostic AI operations harness. It runs as a standalone Node
service (Hono, HTTP + MCP) or as a library. It is a long-running process with
BullMQ workers, not a serverless app, and it has no UI.

## Stack

- **HTTP:** Hono. `createApp().fetch` is `Request -> Response`.
- **Store:** optional. A SQL executor (Postgres dialect) behind
  `src/lib/store/`. No database client is hard-wired.
- **Auth:** an adapter, `(request) => user | null`, in `src/lib/auth/adapter.ts`.
- **Jobs:** BullMQ + ioredis, started in `src/bootstrap.ts`.
- **AI:** Vercel AI SDK (package `ai`) through the AI Gateway. Models are
  gateway ids such as `deepseek/deepseek-v4-flash`.
- **MCP:** `@modelcontextprotocol/sdk`, stateless Streamable HTTP, at
  `/api/mcp` (`src/lib/mcp/`).
- **Notifications:** an adapter, `(notification) => Promise<void>`, in
  `src/lib/notify/`.
- **Build:** tsup (ESM). **Package manager:** pnpm.

## Rules

### 1. The domain pack is the only deployment-specific code

- Anything about one business (table names, status meanings, alert
  thresholds, source ids) lives in `src/domain/`.
- `src/lib/` must stay generic. If harness code needs a domain fact, add a
  field to the contract in `src/lib/domain-pack/types.ts` and read it.
- Prompts in `src/lib/` cover tone and format only.

### 2. Routes are thin

- `src/server/routes/*` handle request and response only.
- Business logic lives in `src/lib/`.
- Register a new route in the table in `src/server/app.ts`.

### 3. LLM calls

- Never install or import `@vercel/ai`. The package is `ai`.
- Call models through `moonGenerateText`, `moonGenerateObject` or
  `moonStreamText` from `src/lib/ai/client.ts`.
- Pick the model with `resolveModelForTask()` from `src/lib/ai/router.ts`.
- Pass `telemetry: { functionId, task, tracingCtx }` on every call.

### 4. Background jobs

- Use BullMQ. Do not add serverless job platforms.
- Put each handler in `src/lib/jobs/handlers/` and route it in
  `src/lib/jobs/worker.ts`. Schedules live in `src/lib/jobs/repeatable.ts`.
- Register cleanup with `registerShutdownTask` so SIGTERM closes workers.

### 5. Data access

- SQL sources are read-only. Go through `getSqlSource(id)` in
  `src/lib/sources/registry.ts`. Never open another pool.
- Model-written SQL is always validated. Only pack-authored SQL may skip
  validation.
- The harness's own state goes through `getStore()`. In a request, use the
  user-scoped store from `requireUser()` (`getStore().forUser(id)`); it
  limits every statement to that user's rows. Use the system store only for
  system work.
- A new store table must be added to `src/lib/store/schema.ts` (with its row
  scope) and `store/schema.sql`. Unknown tables are rejected.
- Never import a database client outside `src/lib/store/` and
  `src/lib/db/readonly-pg.ts`.

### 6. Auth fails closed

- No auth adapter, or one that returns null, means 401. No `MCP_API_KEY` and
  no signed-in user means 401. An empty allowlist allows nothing. A
  user-scoped store cannot reach system tables.

### 7. Notifications go through the notifier

- Never call a messaging service directly. Send a `Notification` with
  `notify()` from `src/lib/notify/`; the host decides where it goes.
- `notify()` never throws. A failed delivery must not fail the work that
  caused it.

### 8. Model tools are for web chat only

- Memory and sandbox tools reach the model only on the `web` channel
  (`src/lib/support/answer.ts`). The MCP endpoint answers questions and never
  hands the model tools.

## Query flow

`handleMoonQuery` (`src/lib/moon/handle-query.ts`) routes once with
`routeQuestion`, then calls `answerSupportQuery` (`src/lib/support/`) or
`processAnalyticsWithRoute` (`src/lib/ai/analytics-pipeline.ts`).

## Commands

- `pnpm install`
- `pnpm dev` (needs Redis: `docker compose up redis -d`)
- `pnpm typecheck && pnpm lint && pnpm test` before finishing a change
- `pnpm build`
