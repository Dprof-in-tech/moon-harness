import type { ApiSourceDefinition } from "@/lib/domain-pack/types";

/**
 * Example API source. Off unless EXAMPLE_API_URL is set. Shows the shape of a
 * non-SQL source: fetch structured data, return it, and the model writes the
 * answer. Replace it with a call to your own service.
 */
export const exampleApi: ApiSourceDefinition = {
  kind: "api",
  id: "example-api",
  label: "the example status API",
  routeDescription:
    "queries the example status API. Answers questions about current service status.",
  isConfigured: () => Boolean(process.env.EXAMPLE_API_URL?.trim()),
  context: "The response is the service's own JSON status document.",
  async fetch() {
    const response = await fetch(process.env.EXAMPLE_API_URL!.trim(), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`example API returned ${response.status}`);
    }
    return (await response.json()) as Record<string, unknown>;
  },
};
