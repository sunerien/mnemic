import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import { ErrorCode, problem, prepareAgentsDocument } from "@mnemic/shared";
import { writePlatformAudit } from "../audit/events.js";
import { projects } from "../db/schema.js";
import { enqueueTask } from "../tasks/repository.js";
import { badRequest, conflict } from "../beliefs/problem-responses.js";
import { ProjectParamsSchema } from "../contracts/memory.js";
import { ProfileQuery, HistoryQuery, CompileBody } from "../contracts/profile.js";
import { readProfile, profileHistory } from "./read.js";

const empty = z.object({}).strict();
const missing = (reply: FastifyReply, requestId: string) =>
  reply
    .code(404)
    .type("application/problem+json")
    .send(
      problem({
        status: 404,
        code: ErrorCode.NOT_FOUND,
        requestId,
        detail: "项目或画像版本不存在",
      }),
    );

export function registerProfileRoutes(
  app: FastifyInstance,
  db: PostgresJsDatabase,
  authenticated: boolean,
) {
  const path = "/v1/projects/:projectId/profile";
  const options = {
    onRequest: async (_request: unknown, reply: FastifyReply) => {
      reply.header("cache-control", "no-store");
    },
  };
  async function scope(params: unknown, reply: FastifyReply, id: string) {
    const result = ProjectParamsSchema.safeParse(params);
    if (!result.success) {
      badRequest(reply, id, "项目 ID 无效", result.error);
      return;
    }
    const projectId = result.data.projectId.toLowerCase();
    const [exists] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!exists) {
      missing(reply, id);
      return;
    }
    return projectId;
  }
  app.get(path, options, async (req, reply) => {
    const q = ProfileQuery.safeParse(req.query);
    if (!q.success) return badRequest(reply, req.id, "画像版本无效", q.error);
    const p = await scope(req.params, reply, req.id);
    if (!p) return reply;
    const page = await readProfile(db, p, q.data.revision ? Number(q.data.revision) : undefined);
    return page ?? missing(reply, req.id);
  });
  app.get(path + "/versions", options, async (req, reply) => {
    const q = HistoryQuery.safeParse(req.query);
    if (!q.success) return badRequest(reply, req.id, "版本分页参数无效", q.error);
    const p = await scope(req.params, reply, req.id);
    if (!p) return reply;
    return profileHistory(
      db,
      p,
      Number(q.data.limit ?? 20),
      q.data.before ? Number(q.data.before) : undefined,
    );
  });
  if (authenticated)
    app.get(
      "/v1/projects/:projectId/agents-md",
      { ...options, exposeHeadRoute: false },
      async (req, reply) => {
        const q = empty.safeParse(req.query);
        if (!q.success) return badRequest(reply, req.id, "不接受查询参数", q.error);
        const p = await scope(req.params, reply, req.id);
        if (!p) return reply;
        const page = await readProfile(db, p);
        if (!page?.revision) return conflict(reply, req.id, "项目画像尚未发布");
        let markdown: string;
        try {
          markdown = (await prepareAgentsDocument("", p, page)).text;
        } catch {
          return conflict(reply, req.id, "画像无法生成为有效的 16 KiB 以内的 AGENTS.md");
        }
        await writePlatformAudit(db, {
          actor: "server",
          action: "profile.export",
          target: p,
          decision: "prepared",
          meta: { project_id: p, revision: page.revision, version: 1 },
        });
        return reply
          .type("text/markdown; charset=utf-8")
          .header("Content-Disposition", 'attachment; filename="AGENTS.md"')
          .header("X-Content-Type-Options", "nosniff")
          .send(markdown);
      },
    );
  if (authenticated)
    app.post(path + "/compile", options, async (req, reply) => {
      const input = z.object({ query: empty, body: CompileBody }).safeParse(req);
      if (!input.success) return badRequest(reply, req.id, "需要确认编译画像", input.error);
      const p = await scope(req.params, reply, req.id);
      if (!p) return reply;
      const { task } = await enqueueTask(db, {
        projectId: p,
        type: "COMPILE_PROFILE",
        payload: {},
        idempotencyKey: "profile:manual:" + uuidv7(),
      });
      return reply.code(202).send({ task_id: task.id });
    });
}
