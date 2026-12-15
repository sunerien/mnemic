import { randomBytes, timingSafeEqual } from "node:crypto";
import { parseEnv } from "node:util";
import { asc, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import { ErrorCode, problem, zodIssues } from "@mnemic/shared";
import { projects } from "./db/schema.js";
import { resolveAuthToken } from "./config.js";
import { parseMasterKey } from "./providers/crypto.js";

export const localOrigin = "http://127.0.0.1:5173";
const random = () => randomBytes(32).toString("hex");

export function localSettings(source: string, hasProviders: boolean) {
  const settings = parseEnv(source);
  let text = source;
  for (const key of ["MNEMIC_AUTH_TOKEN", "MNEMIC_MASTER_KEY"]) {
    const matches = [
      ...source.matchAll(new RegExp("^[ \\t]*(?:export[ \\t]+)?" + key + "[ \\t]*=.*$", "gm")),
    ];
    if (matches.length > 1) throw Error("请先清理 .env 中重复的 " + key);
    if (settings[key]) continue;
    if (key === "MNEMIC_MASTER_KEY" && hasProviders)
      throw Error("已有模型配置，请恢复原 MNEMIC_MASTER_KEY。");
    const line = matches[0]?.[0];
    if (line && !/=\s*(?:""|'')?\s*(?:#.*)?$/.test(line)) throw Error("请检查 .env 中的 " + key);
    const setting = key + "=" + random();
    text = line
      ? text.replace(line, setting)
      : text + (text && !text.endsWith("\n") ? "\n" : "") + setting + "\n";
    if (parseEnv(text)[key] !== setting.slice(key.length + 1)) throw Error("请检查 .env 格式。");
  }
  const result = parseEnv(text);
  resolveAuthToken(result.MNEMIC_AUTH_TOKEN);
  parseMasterKey(result.MNEMIC_MASTER_KEY!);
  return text;
}

// The URL carries a single-use bootstrap ticket, never the persistent Bearer token.
export function localSession(now = () => performance.now()) {
  const ticket = random(),
    session = random(),
    created = now();
  const authorized = new WeakSet<FastifyRequest>();
  let used = false;
  return {
    ticket,
    authorized,
    session,
    accept(request: FastifyRequest, value: string) {
      if (
        request.headers.origin !== localOrigin ||
        request.ip !== "127.0.0.1" ||
        !/^[a-f0-9]{64}$/.test(value)
      )
        return false;
      const exchange = request.method === "POST" && request.raw.url === "/local/session";
      if (exchange) {
        if (
          used ||
          now() - created >= 60_000 ||
          !timingSafeEqual(Buffer.from(ticket), Buffer.from(value))
        )
          return false;
        authorized.add(request);
        used = true;
        return true;
      }
      return (
        used &&
        now() - created < 12 * 3600_000 &&
        timingSafeEqual(Buffer.from(session), Buffer.from(value))
      );
    },
  };
}

const NewProject = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[^\p{Cc}]+$/u),
  })
  .strict();
const projection = { id: projects.id, name: projects.name };
export function registerLocalSetup(
  app: FastifyInstance,
  db: PostgresJsDatabase,
  local: ReturnType<typeof localSession>,
) {
  app.post("/local/session", async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!local.authorized.delete(req))
      return reply
        .code(401)
        .type("application/problem+json")
        .send(
          problem({
            status: 401,
            code: ErrorCode.UNAUTHORIZED,
            detail: "请重新连接",
            requestId: req.id,
          }),
        );
    return reply.send({ session: local.session });
  });
  app.get("/local/projects", async (_, reply) => {
    reply.header("cache-control", "no-store");
    return db
      .select(projection)
      .from(projects)
      .orderBy(asc(projects.name), asc(projects.id))
      .limit(1000);
  });
  app.post("/local/projects", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = NewProject.safeParse(req.body);
    if (!parsed.success)
      return reply
        .code(400)
        .type("application/problem+json")
        .send(
          problem({
            status: 400,
            code: ErrorCode.VALIDATION_FAILED,
            detail: "请输入项目名称",
            errors: zodIssues(parsed.error),
            requestId: req.id,
          }),
        );
    const { name } = parsed.data;
    const result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('mnemic.local.project'),hashtext(${name}))`,
      );
      if (
        (
          await tx
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.name, name))
            .limit(1)
        ).length
      )
        return null;
      return (await tx.insert(projects).values({ id: uuidv7(), name }).returning(projection))[0];
    });
    if (!result)
      return reply
        .code(409)
        .type("application/problem+json")
        .send(
          problem({
            status: 409,
            code: ErrorCode.CONFLICT,
            detail: "项目名称已存在",
            requestId: req.id,
          }),
        );
    return reply.code(201).send(result);
  });
}
