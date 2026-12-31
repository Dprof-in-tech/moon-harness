/**
 * The domain pack: the one place that describes YOUR deployment.
 *
 * Replace the example sources below with your own databases and APIs. Nothing
 * under `src/lib/` should need to change to point the assistant at a new
 * business domain. See `src/lib/domain-pack/types.ts` for every option.
 */

import { defineDomainPack } from "@/lib/domain-pack/validate";
import { exampleApi } from "@/domain/sources/example-api";
import { primaryDatabase } from "@/domain/sources/primary-database";

export const domainPack = defineDomainPack({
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
