import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import { ErrorCode, problem, ToolEventSchema, zodIssues } from "@mnemic/shared";
import type { ZodError } from "zod";
import { ApprovalParamsSchema } from "../contracts/approval.js";
import { auditLog, conversations } from "../db/schema.js";
import { emitDebugTrace, type DebugTrace } from "../debug/trace.js";
import { toolAuditRow } from "./events.js";

/** Receive observations from the authenticated CLI. This route cannot run tools. */
export function registerToolEvents(
  app: FastifyInstance,
  db: PostgresJsDatabase,
  trace: DebugTrace,
) {
  app.post(
    "/projects/:projectId/tool-events",
    {
      onRequest: async (_req, reply) => {
        reply.header("cache-control", "no-store");
      },
    },
    async (req, reply) => {
      const fail = (status: 400 | 404 | 409, detail: string, error?: ZodError) =>
        reply
          .code(status)
          .type("application/problem+json")
          .send(
            problem({
              status,
              requestId: req.id,
              detail,
              // Zod messages can quote unknown field names and enum values.
              ...(error
                ? {
                    errors: zodIssues(error).map(({ path }) => ({
                      path,
                      message: "字段不符合工具审计契约",
                    })),
                  }
                : {}),
              code:
                status === 400
                  ? ErrorCode.VALIDATION_FAILED
                  : status === 404
                    ? ErrorCode.NOT_FOUND
                    : ErrorCode.CONFLICT,
            }),
          );
      const scope = ApprovalParamsSchema.safeParse(req.params);
      const parsed = ToolEventSchema.safeParse(req.body);
      if (!scope.success) return fail(400, "项目参数无效", scope.error);
      if (!parsed.success) return fail(400, "工具事件参数无效", parsed.error);
      const e = parsed.data;
      const [conversation] = await db
        .select({ project: conversations.projectId })
        .from(conversations)
        .where(
          and(
            eq(conversations.id, e.conversation_id),
            eq(conversations.projectId, scope.data.projectId),
          ),
        )
        .limit(1);
      if (conversation?.project !== e.project_id) return fail(404, "项目范围内未找到会话");
      const row = toolAuditRow(e);
      const [inserted] = await db
        .insert(auditLog)
        .values(row)
        .onConflictDoNothing({ target: auditLog.id })
        .returning({ id: auditLog.id });
      if (!inserted) {
        const [prior] = await db
          .select({
            id: auditLog.id,
            actor: auditLog.actor,
            action: auditLog.action,
            target: auditLog.target,
            decision: auditLog.decision,
            meta: auditLog.meta,
          })
          .from(auditLog)
          .where(eq(auditLog.id, e.event_id))
          .limit(1);
        return isDeepStrictEqual(prior, row) ? e : fail(409, "审计事件 ID 已使用");
      }
      const { project_id, conversation_id, call_id, tool_name, result_status } = e;
      emitDebugTrace(trace, {
        event: "tool.execution",
        target_id: e.event_id,
        detail: { project_id, conversation_id, call_id, tool_name, result_status },
      });
      return reply.code(201).send(e);
    },
  );
}
