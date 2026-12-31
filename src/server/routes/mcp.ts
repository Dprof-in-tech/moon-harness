/**
 * /api/mcp - Model Context Protocol endpoint (Streamable HTTP).
 * Auth: `Authorization: Bearer <MCP_API_KEY | user token>`.
 */

import { handleMcpRequest } from "@/lib/mcp/server";

export const GET = handleMcpRequest;
export const POST = handleMcpRequest;
export const DELETE = handleMcpRequest;
