import { ErrorCode, problem } from "@mnemic/shared";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  BeliefParamsSchema,
  HardDeleteBodySchema,
  HardDeleteQuerySchema,
} from "../contracts/memory.js";
import { hardDeleteBelief } from "./hard-delete.js";
import { badRequest, notFound } from "./problem-responses.js";

function invalid(reply: FastifyReply, requestId: string, status: 400 | 415, detail: string) {
  return reply
    .code(status)
    .type("application/problem+json")
    .send(
      problem({
        status,
        code: ErrorCode.VALIDATION_FAILED,
        detail,
        requestId,
      }),
    );
}

export function registerHardDeleteRoute(app: FastifyInstance, db: PostgresJsDatabase) {
  app.register(async (scope) => {
    // Only this operation accepts a single JSON member. No valid confirmation
    // contains a comma. Reject duplicates before JSON.parse can collapse them.
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser("application/json", { parseAs: "string" }, (_request, raw, done) => {
      if (typeof raw !== "string" || raw.includes(",")) return done(null, null);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return done(null, null);
      }
      done(null, parsed);
    });
    scope.delete(
      "/projects/:projectId/beliefs/:id",
      {
        onRequest: async (request, reply) => {
          reply.header("cache-control", "no-store");
          if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""))
            return invalid(reply, request.id, 415, "硬删除要求 Content-Type: application/json");
        },
      },
      async (request, reply) => {
        const params = BeliefParamsSchema.safeParse(request.params);
        if (!params.success)
          return badRequest(reply, request.id, "路径参数非法：必须为 UUID", params.error);
        if (!HardDeleteQuerySchema.safeParse(request.query).success)
          return invalid(reply, request.id, 400, "硬删除要求唯一查询参数 hard=true");
        const body = HardDeleteBodySchema.safeParse(request.body);
        if (!body.success)
          return invalid(reply, request.id, 400, "硬删除要求显式确认 confirm: true");
        const { projectId, id } = params.data;
        const result = await hardDeleteBelief(db, {
          projectId,
          beliefId: id,
          confirm: body.data.confirm,
        });
        if (result === "not_found") return notFound(reply, request.id, id);
        return reply.code(204).send();
      },
    );
  });
}
