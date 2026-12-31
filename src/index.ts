/**
 * Library entry point. Use these to embed the harness in an existing service
 * instead of running the standalone server.
 */

export { bootstrap } from "@/bootstrap";
export { createApp } from "@/server/app";

// Ask a question: routes once, then answers from a data source or the
// knowledge/tool agent.
export {
  handleMoonQuery,
  type MoonQueryResult,
  type HandleMoonQueryInput,
} from "@/lib/moon/handle-query";
export { routeQuestion, type RouteDecision } from "@/lib/ai/query-router";

// Domain pack contract.
export { configureDomainPack } from "@/domain";
export {
  defineDomainPack,
  validateDomainPack,
} from "@/lib/domain-pack/validate";
export type {
  ApiSourceDefinition,
  DomainPack,
  SourceDefinition,
  SqlSourceDefinition,
  TableAccessPolicy,
} from "@/lib/domain-pack/types";
export {
  getSqlSource,
  listConfiguredSources,
  listSources,
} from "@/lib/sources/registry";

// Sandbox VM providers: implement VmProvider for your cloud and register it.
export {
  registerVmProvider,
  type CreateVmOptions,
  type SandboxVm,
  type SandboxVmState,
  type VmProvider,
  type VmProviderDefinition,
} from "@/lib/sandbox/vm-provider";

// Notifications: alerts, case-note drafts and draft-PR news go through one
// function. Send them to Slack, email, a pager or anywhere else.
export {
  configureNotifier,
  webhookNotifier,
  type Notification,
  type Notifier,
} from "@/lib/notify";

// Adapters: bring your own auth and your own database.
export {
  configureAuth,
  jwtAuth,
  type AuthAdapter,
  type AuthUser,
} from "@/lib/auth/adapter";
export {
  configureStore,
  getStore,
  isStoreConfigured,
  type SqlExecutor,
  type StoreClient,
} from "@/lib/store";
