import { writePlatformAudit } from "../audit/events.js";
import { and, asc, eq, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { FastifyInstance } from "fastify";
import {
  BeliefListQuerySchema as ListQuery,
  ProjectParamsSchema as ProjectParams,
  BeliefParamsSchema as BeliefParams,
} from "../contracts/memory.js";
import { beliefs, beliefVersions, messages, observations } from "../db/schema.js";
import { badRequest, notFound, conflict } from "./problem-responses.js";
import { emitDebugTrace, type DebugTrace } from "../debug/trace.js";
import { toApiNumber } from "./serialization.js";

/** 记忆中心只读 API + 基础软删除（#8）：列表/详情/版本时间线/删除/恢复。
 *  硬删除与删除传播归 #11；软删除 = status 'deleted'，检索侧已过滤非 active（#6）。 */

export function registerBeliefReadRoutes(
  app: FastifyInstance,
  db: PostgresJsDatabase,
  debugTrace?: DebugTrace,
): void {
  // ILIKE 通配符转义：用户输入的 % / _ / \ 一律按字面量处理
  const contains = (column: typeof beliefs.subject | typeof beliefs.attribute, q: string) => {
    const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    return sql`${column} ilike ${`%${escaped}%`} escape '\\'`;
  };

  // 列表：状态/画像过滤 + subject/attribute 搜索；当前值随行列出
  app.get("/projects/:projectId/beliefs", async (request, reply) => {
    const params = ProjectParams.safeParse(request.params);
    if (!params.success) {
      return badRequest(reply, request.id, "路径参数非法：projectId 必须为 UUID", params.error);
    }
    const parsed = ListQuery.safeParse(request.query);
    if (!parsed.success) {
      return badRequest(reply, request.id, "列表查询参数非法", parsed.error);
    }
    const { projectId } = params.data;
    const { status, profile, q, limit, offset, type } = parsed.data;
    const conds: SQL[] = [eq(beliefs.projectId, projectId)];
    if (status !== "all") conds.push(eq(beliefs.status, status));
    if (profile) conds.push(eq(beliefs.isProfile, profile === "true"));
    if (type) conds.push(eq(observations.type, type));
    if (q) {
      conds.push(or(contains(beliefs.subject, q), contains(beliefs.attribute, q))!);
    }
    const rows = await db
      .select({
        id: beliefs.id,
        subject: beliefs.subject,
        attribute: beliefs.attribute,
        type: observations.type,
        status: beliefs.status,
        is_profile: beliefs.isProfile,
        confidence: beliefs.confidence,
        salience: beliefs.salience,
        importance: beliefs.importance,
        evidence_count: beliefs.evidenceCount,
        created_at: beliefs.createdAt,
        current_value: beliefVersions.value,
      })
      .from(beliefs)
      .leftJoin(
        beliefVersions,
        and(
          eq(beliefs.currentVersionId, beliefVersions.id),
          eq(beliefVersions.beliefId, beliefs.id),
        ),
      )
      // 不信任跨表引用：来源必须属于当前项目，历史版本的类型不参与列表过滤。
      .leftJoin(
        observations,
        and(
          eq(beliefVersions.sourceObservationId, observations.id),
          eq(observations.projectId, beliefs.projectId),
        ),
      )
      .where(and(...conds))
      .orderBy(asc(beliefs.subject), asc(beliefs.attribute))
      .limit(limit)
      .offset(offset);
    return rows.map((row) => ({
      ...row,
      confidence: toApiNumber(row.confidence),
      salience: toApiNumber(row.salience),
      importance: toApiNumber(row.importance),
    }));
  });

  // 详情：当前值 + 完整版本时间线 + 每版来源（observation → 消息 → 会话，供 UI 跳转）。
  // 项目隔离：URL 强制携带 projectId，跨项目一律 404（不泄露存在性，防 ID 枚举）。
  app.get("/projects/:projectId/beliefs/:id", async (request, reply) => {
    const params = BeliefParams.safeParse(request.params);
    if (!params.success) {
      return badRequest(reply, request.id, "路径参数非法：必须为 UUID", params.error);
    }
    const { projectId, id } = params.data;
    const [belief] = await db
      .select()
      .from(beliefs)
      .where(and(eq(beliefs.id, id), eq(beliefs.projectId, projectId)))
      .limit(1);
    if (!belief) return notFound(reply, request.id, id);
    const [current] = belief.currentVersionId
      ? await db
          .select({ value: beliefVersions.value })
          .from(beliefVersions)
          .where(eq(beliefVersions.id, belief.currentVersionId))
          .limit(1)
      : [];
    const versions = await db
      .select({
        id: beliefVersions.id,
        value: beliefVersions.value,
        valid_from: beliefVersions.validFrom,
        valid_to: beliefVersions.validTo,
        recorded_from: beliefVersions.recordedFrom,
        recorded_to: beliefVersions.recordedTo,
        supersedes_version_id: beliefVersions.supersedesVersionId,
        confidence: beliefVersions.confidence,
        resolver_version: beliefVersions.resolverVersion,
        observation_id: observations.id,
        message_id: observations.evidenceId,
        conversation_id: messages.conversationId,
      })
      .from(beliefVersions)
      .leftJoin(observations, eq(beliefVersions.sourceObservationId, observations.id))
      .leftJoin(messages, eq(observations.evidenceId, messages.id))
      .where(eq(beliefVersions.beliefId, id))
      .orderBy(asc(beliefVersions.recordedFrom));
    return {
      id: belief.id,
      project_id: belief.projectId,
      subject: belief.subject,
      attribute: belief.attribute,
      status: belief.status,
      is_profile: belief.isProfile,
      confidence: toApiNumber(belief.confidence),
      salience: toApiNumber(belief.salience),
      importance: toApiNumber(belief.importance),
      evidence_count: belief.evidenceCount,
      created_at: belief.createdAt,
      current_value: current?.value ?? null,
      versions: versions.map((v) => ({
        id: v.id,
        value: v.value,
        valid_from: v.valid_from,
        valid_to: v.valid_to,
        recorded_from: v.recorded_from,
        recorded_to: v.recorded_to,
        supersedes_version_id: v.supersedes_version_id,
        confidence: toApiNumber(v.confidence),
        resolver_version: v.resolver_version,
        source: v.observation_id
          ? {
              observation_id: v.observation_id,
              message_id: v.message_id,
              conversation_id: v.conversation_id,
            }
          : null,
      })),
    };
  });

  // 基础软删除（#8）：active → deleted；恢复 deleted → active。其余状态迁移拒绝。
  // 与详情同一项目隔离约束。
  app.post("/projects/:projectId/beliefs/:id/delete", async (request, reply) => {
    const params = BeliefParams.safeParse(request.params);
    if (!params.success) {
      return badRequest(reply, request.id, "路径参数非法：必须为 UUID", params.error);
    }
    const { projectId, id } = params.data;
    const updated = await db.transaction((tx) => softDeleteBelief(tx, projectId, id));
    if (updated.length > 0) {
      emitDebugTrace(debugTrace, {
        event: "memory.belief.status_changed",
        target_id: id,
        detail: { project_id: projectId, status: "deleted" },
      });
      return { id, status: "deleted" };
    }
    // 未命中：区分不存在（404）与状态不允许（409）
    const [belief] = await db
      .select()
      .from(beliefs)
      .where(and(eq(beliefs.id, id), eq(beliefs.projectId, projectId)))
      .limit(1);
    if (!belief) return notFound(reply, request.id, id);
    return conflict(reply, request.id, `仅 active 状态可软删除，当前：${belief.status}`);
  });

  app.post("/projects/:projectId/beliefs/:id/restore", async (request, reply) => {
    const params = BeliefParams.safeParse(request.params);
    if (!params.success) {
      return badRequest(reply, request.id, "路径参数非法：必须为 UUID", params.error);
    }
    const { projectId, id } = params.data;
    const updated = await db.transaction(async (tx) => {
      const changed = await tx
        .update(beliefs)
        .set({
          status: "active",
          profileDirty: sql`${beliefs.profileDirty} or ${beliefs.isProfile}`,
        })
        .where(
          and(eq(beliefs.id, id), eq(beliefs.projectId, projectId), eq(beliefs.status, "deleted")),
        )
        .returning({ id: beliefs.id });
      if (changed.length)
        await writePlatformAudit(tx, {
          actor: "server",
          action: "belief.restore",
          target: id,
          decision: "updated",
          meta: { version: 1, project_id: projectId, before: "deleted", after: "active" },
        });
      return changed;
    });
    if (updated.length > 0) {
      emitDebugTrace(debugTrace, {
        event: "memory.belief.status_changed",
        target_id: id,
        detail: { project_id: projectId, status: "active" },
      });
      return { id, status: "active" };
    }
    const [belief] = await db
      .select()
      .from(beliefs)
      .where(and(eq(beliefs.id, id), eq(beliefs.projectId, projectId)))
      .limit(1);
    if (!belief) return notFound(reply, request.id, id);
    return conflict(reply, request.id, `仅 deleted 状态可恢复，当前：${belief.status}`);
  });
}

export async function softDeleteBelief(
  tx: import("../db/memory-lock.js").MemoryTransaction,
  projectId: string,
  id: string,
) {
  // 原子条件更新：状态检查与写同一条 SQL，消除 TOCTOU（并发删除恰好一个成功）

  const changed = await tx
    .update(beliefs)
    .set({
      status: "deleted",
      profileDirty: sql`${beliefs.profileDirty} or ${beliefs.isProfile}`,
    })
    .where(and(eq(beliefs.id, id), eq(beliefs.projectId, projectId), eq(beliefs.status, "active")))
    .returning({ id: beliefs.id });
  if (changed.length)
    await writePlatformAudit(tx, {
      actor: "server",
      action: "belief.delete",
      target: id,
      decision: "updated",
      meta: { version: 1, project_id: projectId, before: "active", after: "deleted" },
    });
  return changed;
}
