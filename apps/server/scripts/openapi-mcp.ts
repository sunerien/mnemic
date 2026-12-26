import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import {
  McpRetainSchema,
  McpDeleteSchema,
  McpReceiptSchema,
  ProblemDetailsSchema,
} from "@mnemic/shared";
import { ForgetResultSchema } from "@mnemic/shared/memory";
import { ProjectParamsSchema } from "../src/contracts/memory.js";

export function registerMcpPaths(registry: OpenAPIRegistry) {
  const problem = registry.register("ProblemDetails", ProblemDetailsSchema);
  const headers = z.object({ "x-request-id": z.string() });
  const error = (description: string) => ({
    description,
    headers,
    content: { "application/problem+json": { schema: problem } },
  });
  for (const name of ["retain", "delete_memory"] as const) {
    const retaining = name === "retain";
    registry.registerPath({
      method: "post",
      path: "/v1/projects/{projectId}/mcp/" + name,
      operationId: retaining ? "retainAgentMemory" : "deleteAgentMemory",
      tags: ["Memory"],
      summary: retaining
        ? "Extract and evaluate external agent evidence"
        : "Soft-delete an active memory for an external agent",
      description:
        "Internal HTTP bridge for the local stdio adapter. Requires operator Bearer, database, master key and literal confirm=true. No browser Origin. Successful writes include a transactional audit. Do not automatically retry an ambiguous outcome. " +
        (retaining
          ? "May incur extraction and deferred indexing costs. Returns one Gate decision per valid extracted candidate. WRITE reports ingestion routing, not necessarily a new belief. An empty array means no valid candidates."
          : "Active to deleted only. No hard deletion or model call."),
      request: {
        params: ProjectParamsSchema,
        body: {
          required: true,
          content: {
            "application/json": { schema: retaining ? McpRetainSchema : McpDeleteSchema },
          },
        },
      },
      responses: {
        200: {
          description: "Committed and audited",
          headers: headers.extend({ "Cache-Control": z.literal("no-store") }),
          content: {
            "application/json": { schema: retaining ? McpReceiptSchema : ForgetResultSchema },
          },
        },
        400: error("Invalid scope, JSON, confirmation or arguments"),
        401: error("Missing or invalid Bearer"),
        403: error("Browser Origin rejected"),
        404: error("Unavailable route, project or memory"),
        ...(!retaining
          ? { 409: error("Memory is not active") }
          : { 503: error("Model quota unavailable") }),
        413: error("Payload too large"),
        415: error("JSON required"),
        429: error("Request or model budget exhausted"),
        500: error("Processing, persistence or audit failure"),
      },
    });
  }
}
