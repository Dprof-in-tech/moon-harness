/**
 * The domain pack: the one place that describes YOUR deployment.
 *
 * Working from a clone: replace the example sources below with your own
 * databases and APIs. Using the npm package: build your own pack and pass it
 * to `configureDomainPack()` before `bootstrap()`.
 *
 * Nothing under `src/lib/` should need to change to point the assistant at a
 * new business domain. See `src/lib/domain-pack/types.ts` for every option.
 */

import type { DomainPack } from "@/lib/domain-pack/types";
import { defineDomainPack } from "@/lib/domain-pack/validate";
import { exampleApi } from "@/domain/sources/example-api";
import { primaryDatabase } from "@/domain/sources/primary-database";

const examplePack = defineDomainPack({
  app: {
    name: process.env.APP_NAME?.trim() || "Moon",
    description:
      process.env.APP_DESCRIPTION?.trim() || "an internal operations assistant",
  },
  sources: [primaryDatabase, exampleApi],
  defaultSourceId: primaryDatabase.id,
  knowledge: {
    dir: "knowledge",
  },
  routeExamples: [],
});

let active: DomainPack = examplePack;

/**
 * Replace the pack this process uses. Call it once, before `bootstrap()`:
 * sources, schedules and prompts read the pack when they start.
 */
export function configureDomainPack(pack: DomainPack): void {
  active = defineDomainPack(pack);
}

/** The pack in use. Always reads through to the configured one. */
export const domainPack: DomainPack = new Proxy({} as DomainPack, {
  get: (_target, key) => active[key as keyof DomainPack],
  has: (_target, key) => key in active,
  ownKeys: () => Reflect.ownKeys(active),
  getOwnPropertyDescriptor: (_target, key) =>
    Reflect.getOwnPropertyDescriptor(active, key),
});
