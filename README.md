# Moon

An AI operations harness you point at your own data. It runs as a standalone
service (HTTP and MCP) or as a library inside an existing Node backend.

You describe your deployment in one place, the **domain pack** (`src/domain/`):
which databases and APIs exist, what the tables mean, which checks should
raise alerts. Everything under `src/lib/` is generic and reads that pack.

## What it does

- **Answers questions.** Each question is routed once, either to a data source
  (natural language to read-only SQL, or an API fetch) or to the knowledge
  agent (your markdown pages and skills).
- **Guards the SQL.** Read-only pools, statement validation, row and time
  limits, and a per-source table and column allow/deny policy.
- **Watches your data.** Alert checks run on a schedule and notify only when
  they find something.
- **Speaks MCP.** `POST /api/mcp` is an authenticated Streamable HTTP MCP
  server (`ask`, `list_sources`).
- **Works in a sandbox.** Optional VM per session for running commands (GCP
  built in, other clouds through a provider interface), with a fix loop that
  opens draft PRs on allowlisted repos only.
- **Remembers.** Durable facts, incident records, and case notes that are
  used only after a person confirms them.
- **Traces every LLM call** to Langfuse with model, cost, and a decision trace.

## Sample use cases

Each of these is a domain pack plus a few markdown pages. None needs changes
to the harness.

- **Ask the database in plain language.** "How many orders failed yesterday,
  by reason?" Point a SQL source at a read-only replica, describe what the
  tables mean, and the team gets answers without writing SQL or waiting for
  an analyst.
- **Alerts that only speak when something is wrong.** Stuck orders, a queue
  that stopped draining, a sign-up rate that fell off: write the check as one
  query and a threshold, give it a cron, and it notifies your channel of
  choice with a cooldown.
- **A runbook assistant.** Put procedures and policies in `knowledge/` and
  step-by-step workflows in `skills/`. On-call staff ask "what do I do when
  the payout job fails?" and get the documented answer.
- **A data tool for your own agents.** Other agents and IDE assistants call
  the MCP endpoint (`ask`, `list_sources`) and get guarded, read-only access
  to your data without holding database credentials.
- **Incident memory.** Link the conversations and fix attempts for one
  affected record, then save how it was resolved as a case note. A person
  confirms the note before it is ever reused.
- **Reproduce and propose a fix.** With the sandbox on, the assistant
  reproduces a bug in a throwaway VM, patches it, runs the tests and opens a
  draft pull request on a repo you allowlisted. It never merges.
- **One assistant over several systems.** Declare a database and a few
  internal APIs as sources; each question is routed to the one that can
  answer it.

## Where it fits

Moon suits teams that run a service with a database behind it and field a
steady stream of "what happened to X?" questions.

| Industry                   | Typical application                                                   |
| -------------------------- | --------------------------------------------------------------------- |
| Finance and fintech        | Transaction lookups, settlement and failure-rate alerts, ops Q&A      |
| Healthcare                 | Scheduling and capacity questions, claim status, queue alerts         |
| E-commerce and retail      | Order and fulfilment status, stock checks, refund investigations      |
| Logistics and delivery     | Shipment tracing, late-delivery alerts, carrier performance           |
| SaaS and developer tools   | Account and usage lookups for support, on-call runbooks, bug fixes    |
| Marketplaces               | Seller and listing questions, dispute history, payout monitoring      |
| Telecom and utilities      | Outage and ticket lookups, provisioning status, usage anomalies       |
| Insurance                  | Policy and claim lookups, backlog alerts                              |
| Education                  | Enrolment and records questions, admin runbooks                       |
| Travel and hospitality     | Booking lookups, cancellation and overbooking alerts                  |
| Government and non-profits | Case status questions, service backlog monitoring                     |
| Internal platform teams    | A shared data and runbook assistant, exposed to other agents over MCP |

It reads data and reports; it does not write to your systems. The SQL guard,
table and column policy, and fail-closed auth reduce what the model can
reach, but they are not a compliance certification. In regulated settings
(payments, health, personal data), point sources at a read-only role, deny
sensitive columns in the pack, and review what your model provider receives.

## Quick start

Requires Node 22+, pnpm and Redis.

```bash
pnpm install
cp .env.example .env          # fill in the "Required" block
docker compose up redis -d
pnpm dev                      # http://localhost:3000
```

`GET /health` reports what is configured.

## Point it at your domain

Working from a clone, edit `src/domain/`. Installed from npm, build the same
object in your own code and pass it to `configureDomainPack()`. A SQL source
looks like this:

```ts
export const primaryDatabase: SqlSourceDefinition = {
  kind: "sql",
  id: "primary",
  label: "the primary application database",
  routeDescription: "runs read-only SQL against the application database...",
  connection: { urlEnv: "DATABASE_URL" },
  businessContext: "An order belongs to one customer. amount is in cents.",
  sqlRules: "Always filter deleted_at IS NULL.",
  tableAccess: { denyColumns: { "*": ["password_hash"] } },
};
```

The live schema is introspected for you. The pack supplies what a schema
cannot say. See `src/lib/domain-pack/types.ts` for every option, including
API sources, zero-row entity recovery, and incident lookups.

Alert checks are declared in the same pack. A check runs on its cron and sends
a notification only when it triggers:

```ts
alertChecks: [
  {
    id: "stuck-orders",
    description: "Orders pending for more than an hour",
    cron: "*/5 * * * *",
    cooldownSeconds: 1800,
    async run({ query }) {
      const { rows } = await query(
        "primary",
        "SELECT count(*)::int AS n FROM orders WHERE status = 'pending' AND created_at < now() - interval '1 hour'",
      );
      const n = Number(rows[0]?.n ?? 0);
      return { triggered: n > 0, message: `${n} orders stuck in pending` };
    },
  },
],
```

Add standing knowledge as markdown in `knowledge/` (see
`knowledge/README.md`) and step-by-step workflows in `skills/`.

## Use it as a library

```ts
import {
  bootstrap,
  configureDomainPack,
  createApp,
  handleMoonQuery,
} from "moon-harness";

// Your deployment: sources, alert checks, app name. Set it before bootstrap().
configureDomainPack({
  app: { name: "Orbit", description: "a billing operations assistant" },
  sources: [billingDatabase],
  defaultSourceId: billingDatabase.id,
});

await bootstrap(); // sources, workers, schedules
const app = createApp(); // app.fetch: Request -> Response
// Mount app.fetch in Express, Fastify, Hono, Bun, or a Next route handler,
// or call handleMoonQuery() directly and skip HTTP.
```

## Adapters

The harness owns no user accounts, needs no particular database and talks to
no chat or email service. Four seams let you plug in your own.

**Auth.** A function from a request to a user. Built in: HS256 bearer JWTs
(`AUTH_JWT_SECRET`). Anything else:

```ts
import { configureAuth } from "moon-harness";

configureAuth(async (request) => {
  const session = await mySessions.verify(request.headers.get("authorization"));
  return session ? { id: session.userId, email: session.email } : null;
});
```

With no adapter and no secret, every user route answers 401. Admin routes
(`POST /api/alerts/run`) also need the user's email in `ADMIN_EMAILS`. MCP accepts `MCP_API_KEY` or
a signed-in user.

**Store.** Chat history, user skills, memory and decision
records. Optional: without a store the harness still answers questions. Set
`STORE_DATABASE_URL` to any Postgres and apply `store/schema.sql`, or hand
over an executor for your own driver:

```ts
import { configureStore } from "moon-harness";

configureStore(async (sql, params) => ({ rows: await db.unsafe(sql, params) }));
```

The executor receives Postgres-dialect SQL with `$1` parameters, so it works
with `pg`, postgres.js, Neon, PGlite and similar. It does not target MySQL
or document databases. Each user's queries are limited to their own rows by
the harness (`src/lib/store/schema.ts`), not by database policies.

**Notifications.** Alerts, the weekly report, case-note drafts and draft-PR
news all go through one function. Set `NOTIFY_WEBHOOK_URL` to have each one
POSTed as JSON (a Slack incoming-webhook URL works as is), or send them
anywhere yourself:

```ts
import { configureNotifier } from "moon-harness";

configureNotifier(async ({ kind, title, text, data }) => {
  await pager.send({ summary: title, details: text, kind, data });
});
```

With no notifier, alert checks do not run and nothing is sent.

**Sandbox VM.** `registerVmProvider` adds a cloud; see
`docs/sandbox-setup.md`.

## HTTP routes

| Route                              | Who         | What                           |
| ---------------------------------- | ----------- | ------------------------------ |
| `GET /health`                      | anyone      | What is configured and healthy |
| `POST /api/chat`                   | user        | Ask a question, streamed (SSE) |
| `GET /api/chat/sessions`           | user        | The user's chat sessions       |
| `/api/skills`, `/api/skills/:id`   | user        | The user's skills              |
| `POST /api/case-notes/:id/confirm` | owner/admin | Confirm a case note draft      |
| `POST /api/case-notes/:id/dismiss` | owner/admin | Dismiss a case note draft      |
| `POST /api/alerts/run`             | admin       | Run alert checks now           |
| `POST /api/mcp`                    | key or user | MCP server                     |
| `POST /api/webhooks/github`        | GitHub      | CI results for draft PRs       |

## Commands

| Command          | What it does                          |
| ---------------- | ------------------------------------- |
| `pnpm dev`       | Run the service with reload           |
| `pnpm build`     | Bundle to `dist/` (service + library) |
| `pnpm start`     | Run the built service                 |
| `pnpm test`      | Unit tests                            |
| `pnpm typecheck` | TypeScript                            |
| `pnpm lint`      | ESLint                                |

## Layout

```
src/domain/       your deployment: sources, alert checks, app name
src/lib/          the harness (generic)
src/server/       Hono app, routes, standalone entry
src/bootstrap.ts  starts sources, workers, schedules, tracing
knowledge/        markdown pages the router can attach to a question
skills/           workflows the model follows for a kind of question
store/            schema.sql for the optional store
docs/             sandbox setup
```

## License

MIT. See [LICENSE](LICENSE).
