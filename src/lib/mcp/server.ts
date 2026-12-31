/**
 * Model Context Protocol server (Streamable HTTP, stateless).
 *
 * Each request gets its own server + transport, so the endpoint scales
 * horizontally with no session affinity. Works with any MCP client that
 * supports Streamable HTTP.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { domainPack } from "@/domain";
import { authenticateMcp, type McpPrincipal } from "@/lib/mcp/auth";
import { mcpTools, type McpToolDefinition } from "@/lib/mcp/tools";

function toToolResult(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text:
          typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
  };
}

export function buildMcpServer(
  principal: McpPrincipal,
  tools: McpToolDefinition[] = mcpTools,
): McpServer {
  const server = new McpServer({
    name: domainPack.app.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    version: "1.0.0",
  });

  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema.shape,
        annotations: { readOnlyHint: tool.readOnly },
      },
      async (args: Record<string, unknown>) => {
        try {
          // The SDK has already validated `args` against the schema.
          return toToolResult(await tool.handler(args as never, { principal }));
        } catch (error) {
          console.error(`[mcp] Tool "${tool.name}" failed:`, error);
          return {
            ...toToolResult(
              `Tool "${tool.name}" failed: ${error instanceof Error ? error.message : "unknown error"}`,
            ),
            isError: true,
          };
        }
      },
    );
  }

  return server;
}

export async function handleMcpRequest(request: Request): Promise<Response> {
  const principal = await authenticateMcp(request);
  if (!principal) {
    return Response.json(
      {
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized" },
        id: null,
      },
      { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
    );
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const server = buildMcpServer(principal);
  await server.connect(transport);
  return transport.handleRequest(request);
}
