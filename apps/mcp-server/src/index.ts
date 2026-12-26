#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";
import { createAdapter, tools } from "./adapter.js";

async function start() {
  const call = createAdapter(process.env);
  // Dispatch before strict input parsing so even unconfirmed writes reach the denial audit.
  const server = new Server({ name: "mnemic", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ name, description, schema }) => ({
      name,
      description,
      inputSchema: { ...zodToJsonSchema(schema), type: "object" as const },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
    call(request.params.name, request.params.arguments ?? {}, extra.signal),
  );
  await server.connect(new StdioServerTransport());
}
start().catch(() => {
  console.error(
    "Mnemic MCP startup failed. Check MNEMIC_PROJECT_ID, MNEMIC_AUTH_TOKEN and MNEMIC_SERVER_URL.",
  );
  process.exitCode = 1;
});
