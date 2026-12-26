import { and, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { uuidv7 } from "uuidv7";
import {
  ErrorCode,
  problem,
  McpDeleteSchema,
  McpRetainSchema,
  McpReceiptSchema,
  type McpDecision,
} from "@mnemic/shared";
import { writePlatformAudit } from "../audit/events.js";
import { badRequest, conflict } from "../beliefs/problem-responses.js";
import { softDeleteBelief } from "../beliefs/read-routes.js";
import { applyExtraction } from "../chat/writeback.js";
import { ProjectParamsSchema } from "../contracts/memory.js";
import { lockMemoryProject } from "../db/memory-lock.js";
import { projects, beliefs, conversations, messages } from "../db/schema.js";
import { emitDebugTrace, type DebugEvent } from "../debug/trace.js";
import { extractCandidates } from "../extraction/extractor.js";
import { captureFeatureFlags } from "../flags/runtime.js";
import { writeAuditLog } from "../gate/audit.js";
import { sanitizeText } from "../gate/secrets.js";
import { resolveModel, type ResolveOptions } from "../providers/slots.js";
import { enqueueTask } from "../tasks/repository.js";

type Operation = "retain" | "delete_memory";
function record(
  db: PostgresJsDatabase,
  operation: Operation,
  decision: "completed" | "unauthorized" | "unconfirmed" | "failed" | "rejected",
  projectId?: string,
  target = "server",
) {
  return writePlatformAudit(db, {
    actor: "server",
    action: "mcp.write",
    decision,
    target,
    meta: { version: 1, operation, ...(projectId ? { project_id: projectId } : {}) },
  });
}
function missing(reply: FastifyReply, requestId: string) {
  return reply
    .code(404)
    .type("application/problem+json")
    .send(
      problem({ status: 404, code: ErrorCode.NOT_FOUND, requestId, detail: "项目或记忆不存在" }),
    );
}

async function retain(
  db: PostgresJsDatabase,
  key: Buffer,
  projectId: string,
  text: string,
  options: ResolveOptions,
) {
  const clean = sanitizeText(text);
  const flagsSnapshot = await captureFeatureFlags(db, options, { operation: "memory_write" });
  // There is no conversation until the extraction succeeds. Account for the call at project scope.
  const { model } = await resolveModel(db, key, "extraction", {
    ...options,
    usageContext: { projectId, conversationId: null, purpose: "extraction" },
  });
  const result = await extractCandidates(model, clean.text, { propagateQuotaErrors: true });
  if (result.degraded) throw Error("MCP extraction failed");

  const evidenceId = uuidv7(),
    conversationId = uuidv7(),
    now = new Date();
  const events: DebugEvent[] = [
    {
      event: "memory.extraction.completed",
      target_id: evidenceId,
      detail: {
        project_id: projectId,
        conversation_id: conversationId,
        attempts: result.attempts,
        candidates_count: result.candidates.length,
        dropped_count: result.droppedCount,
        degraded: false,
      },
    },
  ];
  const receipt = await db.transaction(async (tx) => {
    await lockMemoryProject(tx, projectId);
    await tx
      .insert(conversations)
      .values({ id: conversationId, projectId, title: "MCP retain", startedAt: now, endedAt: now });
    await tx.insert(messages).values({
      id: evidenceId,
      conversationId,
      speaker: "tool",
      rawText: clean.text,
      msgTime: now,
      extractedAt: now,
    });
    for (const hit of clean.hits)
      await writeAuditLog(tx, {
        actor: "gate",
        action: "redact",
        target: evidenceId,
        decision: "redacted",
        meta: { pattern: hit.pattern, count: hit.count },
      });
    const decisions: McpDecision[] = [];
    await applyExtraction(
      tx,
      { projectId, text: clean.text, evidenceId, channel: "mcp" },
      conversationId,
      result,
      { ...options, flagsSnapshot, debugTrace: (e) => events.push(e) },
      async ({ beliefVersionId }) => {
        await enqueueTask(tx, {
          projectId,
          type: "REEMBED",
          payload: { belief_version_id: beliefVersionId },
          idempotencyKey: "embed:" + beliefVersionId,
        });
      },
      undefined,
      (d) => decisions.push(d),
    );
    await record(tx, "retain", "completed", projectId, evidenceId);
    return McpReceiptSchema.parse({ project_id: projectId, evidence_id: evidenceId, decisions });
  });
  for (const event of events) emitDebugTrace(options.debugTrace, event);
  return receipt;
}

export function registerMcpRoutes(
  app: FastifyInstance,
  db: PostgresJsDatabase,
  key: Buffer,
  options: ResolveOptions,
) {
  for (const operation of ["retain", "delete_memory"] as const) {
    app.post(
      "/v1/projects/:projectId/mcp/" + operation,
      {
        onRequest: async (request, reply) => {
          reply.header("cache-control", "no-store");
          if (request.headers.origin !== undefined)
            return reply
              .code(403)
              .type("application/problem+json")
              .send(
                problem({
                  status: 403,
                  code: ErrorCode.FORBIDDEN,
                  requestId: request.id,
                  detail: "不接受浏览器来源",
                }),
              );
          if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""))
            return reply
              .code(415)
              .type("application/problem+json")
              .send(
                problem({
                  status: 415,
                  code: ErrorCode.VALIDATION_FAILED,
                  requestId: request.id,
                  detail: "仅接受 JSON",
                }),
              );
        },
        // A denied Bearer request never reaches parsing. Audit the operation alone after rejection.
        onSend: async (request, reply, payload) => {
          const status = reply.statusCode;
          if (status < 400 || status === 429) return payload;
          const scope =
            status === 401
              ? undefined
              : ProjectParamsSchema.safeParse(request.params).data?.projectId.toLowerCase();
          const decision =
            status === 401
              ? "unauthorized"
              : status >= 500
                ? "failed"
                : status === 400 &&
                    request.body &&
                    typeof request.body === "object" &&
                    (!("confirm" in request.body) || request.body.confirm !== true)
                  ? "unconfirmed"
                  : "rejected";
          try {
            await record(db, operation, decision, scope);
          } catch {
            request.log.error("MCP rejection audit unavailable");
          }
          return payload;
        },
      },
      async (request, reply) => {
        const params = ProjectParamsSchema.safeParse(request.params);
        if (!params.success) return badRequest(reply, request.id, "项目 ID 无效", params.error);
        const projectId = params.data.projectId.toLowerCase();
        const input = (operation === "retain" ? McpRetainSchema : McpDeleteSchema).safeParse(
          request.body,
        );
        if (!input.success)
          return badRequest(reply, request.id, "需要明确确认和有效参数", input.error);
        if ("text" in input.data) {
          const [project] = await db
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.id, projectId));
          if (!project) return missing(reply, request.id);
          return retain(db, key, projectId, input.data.text, options);
        }
        const { id } = input.data;
        const deleted = await db.transaction(async (tx) => {
          const changed = await softDeleteBelief(tx, projectId, id);
          if (!changed.length) return false;
          await record(tx, "delete_memory", "completed", projectId, id);
          return true;
        });
        if (!deleted) {
          const [row] = await db
            .select({ id: beliefs.id })
            .from(beliefs)
            .where(and(eq(beliefs.id, id), eq(beliefs.projectId, projectId)));
          return row
            ? conflict(reply, request.id, "只能删除生效中的记忆")
            : missing(reply, request.id);
        }
        emitDebugTrace(options.debugTrace, {
          event: "memory.belief.status_changed",
          target_id: id,
          detail: { project_id: projectId, status: "deleted" },
        });
        return { id, status: "deleted" };
      },
    );
  }
}
