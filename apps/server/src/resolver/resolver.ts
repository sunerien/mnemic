import { captureFeatureFlags, type FeatureFlagOptions } from "../flags/runtime.js";
import { eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { uuidv7 } from "uuidv7";
import { beliefVersions, beliefs, observations } from "../db/schema.js";
import { AssertionIntentPolicy, type IntentPolicy } from "./intent-policy.js";
import { decideRelation } from "./policies.js";
import { noopTraceWriter, type ConflictRelation, type ResolutionTraceWriter } from "./types.js";
import { classifyValues } from "./value-compare.js";

export type ObservationRow = typeof observations.$inferSelect;
export type BeliefRow = typeof beliefs.$inferSelect;

/** Resolver 版本：写入 belief_versions.resolver_version 与 trace（算法变更需升版，否则历史不可比） */
export const RESOLVER_VERSION = "0.2.1";

// A0 启发式系数（校准归 #12 评测平台，勿分散硬编码）
export const STRENGTHEN_BOOST = 0.1;
export const WEAKEN_PENALTY = 0.2;

export interface ResolveParams {
  projectId: string;
  /** 已落库的 Observation 行（落库归 #16，本接口只消费） */
  observation: ObservationRow;
  /** 同 project+subject+attribute 的当前 Belief（调用方 #16 保证匹配） */
  belief: BeliefRow;
}

export interface ResolveResult {
  /** null = IntentPolicy 裁决 ignore，未作用于 Belief */
  relation: ConflictRelation | null;
  resultVersionId: string | null;
}

export interface ResolverDeps extends FeatureFlagOptions {
  intentPolicy?: IntentPolicy;
  traceWriter?: ResolutionTraceWriter;
  now?: () => Date;
}

/**
 * Resolver 编排（被 #16 进程内同步调用）：
 * Intent（预留接口）→ Authority/Temporal/Conflict 纯函数矩阵 → 事务落库 → trace 留痕。
 * 落库规则：
 *   strengthen/weaken（权威驳回）不建版本，调整 evidence_count/confidence，只有新佐证更新确认时间；
 *   weaken（迟到证据）建历史版本入链（valid_to=当前版本 valid_from），当前值不动；
 *   extend/supersede 建当前版本，旧版本双时态关闭（valid_to=新证据生效时点，recorded_to=now）。
 * 画像类 Belief 四态变更均置 profile_dirty（#41 触发链）。
 * 读取路径不在本模块：此处没有任何 SELECT 后的写回，检索侧不改 confidence/salience。
 */
export async function resolveObservation(
  db: PostgresJsDatabase,
  params: ResolveParams,
  deps: ResolverDeps = {},
): Promise<ResolveResult> {
  const intentPolicy = deps.intentPolicy ?? new AssertionIntentPolicy();
  const flagsSnapshot = await captureFeatureFlags(db, deps, { operation: "memory_write" });
  const sink = deps.traceWriter ?? noopTraceWriter;
  const traceWriter: ResolutionTraceWriter = {
    write: (record) => sink.write({ ...record, flagsSnapshot }),
  };
  const now = deps.now ?? (() => new Date());
  const { observation, belief, projectId } = params;

  // 1. 当前版本与其来源 Observation 的权威（权威创建即写入，非此处现算）
  const [current] = belief.currentVersionId
    ? await db
        .select()
        .from(beliefVersions)
        .where(eq(beliefVersions.id, belief.currentVersionId))
        .limit(1)
    : [undefined];
  let currentAuthority = 0;
  if (current?.sourceObservationId) {
    const [src] = await db
      .select({ authority: observations.authority })
      .from(observations)
      .where(eq(observations.id, current.sourceObservationId))
      .limit(1);
    currentAuthority = src?.authority ?? 0;
  }

  // 2. Intent Policy（#17 落地 AssertionIntentPolicy 为默认；值关系是无立场的事实计算，先于意图评估）
  const valueRelation = current ? classifyValues(current.value, observation.value) : "conflict";
  const verdict = intentPolicy.decide({
    intent: observation.assertionIntent,
    valueRelation,
    sourceType: observation.sourceType,
  });
  if (verdict.action === "ignore") {
    await traceWriter.write({
      projectId,
      beliefId: belief.id,
      observationId: observation.id,
      relation: null,
      confidenceBefore: belief.confidence === null ? null : Number(belief.confidence),
      confidenceAfter: belief.confidence === null ? null : Number(belief.confidence),
      policies: { intent: { action: "ignore", intent: observation.assertionIntent } },
      previousVersionId: belief.currentVersionId,
      resultVersionId: null,
      resolverVersion: RESOLVER_VERSION,
    });
    return { relation: null, resultVersionId: null };
  }
  if (verdict.action === "retract") {
    // RETRACT：信念失效留痕（不物理删除）——status='retracted'，当前版本双时态关闭，版本链保留可查证
    const at = now();
    await db.transaction(async (tx) => {
      if (current) {
        await tx
          .update(beliefVersions)
          .set({ validTo: at, recordedTo: at })
          .where(eq(beliefVersions.id, current.id));
      }
      await tx
        .update(beliefs)
        .set({
          status: "retracted",
          currentVersionId: null,
          ...(belief.isProfile ? { profileDirty: true } : {}),
        })
        .where(eq(beliefs.id, belief.id));
    });
    await traceWriter.write({
      projectId,
      beliefId: belief.id,
      observationId: observation.id,
      relation: null,
      confidenceBefore: belief.confidence === null ? null : Number(belief.confidence),
      confidenceAfter: belief.confidence === null ? null : Number(belief.confidence),
      policies: { intent: { action: "retract", intent: observation.assertionIntent } },
      previousVersionId: current?.id ?? null,
      resultVersionId: null,
      resolverVersion: RESOLVER_VERSION,
    });
    return { relation: null, resultVersionId: null };
  }

  // 3. Temporal/Conflict 判定（valid_time 兜底规则见 schema 注释，#3 已固化）
  const incomingValidFrom = observation.validTime ?? observation.recordedAt;
  const outcome = decideRelation({
    authorityEnabled: flagsSnapshot.flags.authority_resolution,
    incomingAuthority: observation.authority,
    currentAuthority,
    incomingValidFrom,
    currentValidFrom: current?.validFrom ?? new Date(0),
    currentValidTo: current?.validTo ?? null,
    valueRelation,
  });

  // 4. 事务落库
  const at = now();
  let resultVersionId: string | null = null;
  const confidenceBefore = belief.confidence === null ? null : Number(belief.confidence);
  let confidenceAfter = confidenceBefore;
  await db.transaction(async (tx) => {
    const markDirty = belief.isProfile ? { profileDirty: true } : {};
    const bumpEvidence = sql`${beliefs.evidenceCount} + 1`;
    const currentConfidence = Number(belief.confidence ?? 0.5);

    if (outcome.relation === "strengthen") {
      confidenceAfter = Math.min(1, currentConfidence + STRENGTHEN_BOOST);
      // Match the version we evaluated. Read the immutable timestamp in PG to retain
      // microseconds and take the maximum against the locked row, even on late delivery.
      const confirmedAt = sql`greatest(${beliefs.lastConfirmedAt}, (
        select o.recorded_at from observations o
        join messages m on m.id = o.evidence_id
        join conversations c on c.id = m.conversation_id and c.project_id = o.project_id
        join belief_versions v on v.id = ${current?.id ?? null}
        join observations source on source.id = v.source_observation_id
        join messages sm on sm.id = source.evidence_id
        join conversations sc on sc.id = sm.conversation_id and sc.project_id = source.project_id
        where o.id = ${observation.id}
          and o.project_id = ${beliefs.projectId} and source.project_id = o.project_id
          and o.subject = ${beliefs.subject} and o.attribute = ${beliefs.attribute}
          and source.subject = o.subject and source.attribute = o.attribute
          and o.evidence_id <> source.evidence_id
          and ${beliefs.status} = 'active' and ${beliefs.currentVersionId} = v.id
          and v.belief_id = ${beliefs.id} and v.recorded_to is null
          and o.recorded_at >= ${beliefs.createdAt}
      ))`;
      await tx
        .update(beliefs)
        .set({
          evidenceCount: bumpEvidence,
          lastConfirmedAt: confirmedAt,
          confidence: String(confidenceAfter),
          ...markDirty,
        })
        .where(eq(beliefs.id, belief.id));
    } else if (
      outcome.relation === "weaken" &&
      outcome.detail.reason === "late_evidence" &&
      current
    ) {
      // 历史版本是旁支事实，不取代任何版本：supersedesVersionId 有意留空（非遗漏）。
      // 该字段语义 = "本版本取代了谁"；迟到证据没有取代当前版本。
      // 版本时间线（#8）按 belief_id + valid_from 查询，不依赖取代链遍历，故旁支可达。
      const id = uuidv7();
      await tx.insert(beliefVersions).values({
        id,
        beliefId: belief.id,
        value: observation.value,
        validFrom: incomingValidFrom,
        validTo: current.validFrom,
        recordedFrom: at,
        sourceObservationId: observation.id,
        resolverVersion: RESOLVER_VERSION,
        confidence: observation.confidence,
      });
      await tx
        .update(beliefs)
        .set({ evidenceCount: bumpEvidence, ...markDirty })
        .where(eq(beliefs.id, belief.id));
      resultVersionId = id;
    } else if (outcome.relation === "weaken") {
      confidenceAfter = Math.max(0, currentConfidence - WEAKEN_PENALTY);
      await tx
        .update(beliefs)
        .set({
          evidenceCount: bumpEvidence,
          confidence: String(confidenceAfter),
          ...markDirty,
        })
        .where(eq(beliefs.id, belief.id));
    } else {
      // extend / supersede
      const id = uuidv7();
      await tx.insert(beliefVersions).values({
        id,
        beliefId: belief.id,
        value: observation.value,
        validFrom: incomingValidFrom,
        recordedFrom: at,
        supersedesVersionId: current?.id ?? null,
        sourceObservationId: observation.id,
        resolverVersion: RESOLVER_VERSION,
        confidence: observation.confidence,
      });
      if (current) {
        await tx
          .update(beliefVersions)
          .set({ validTo: incomingValidFrom, recordedTo: at })
          .where(eq(beliefVersions.id, current.id));
      }
      await tx
        .update(beliefs)
        .set({
          currentVersionId: id,
          // 新版本可让撤回的信念生效。软删除只能显式恢复，按更新时的行状态判断，避免覆盖并发删除。
          status: sql`case when ${beliefs.status} = 'deleted' then ${beliefs.status} else 'active' end`,
          evidenceCount: bumpEvidence,
          confidence: observation.confidence ?? belief.confidence,
          ...markDirty,
        })
        .where(eq(beliefs.id, belief.id));
      confidenceAfter =
        observation.confidence === null ? confidenceBefore : Number(observation.confidence);
      resultVersionId = id;
    }
  });

  // 5. trace 留痕（决策 11；落库归 #18 替换 writer）
  await traceWriter.write({
    projectId,
    beliefId: belief.id,
    observationId: observation.id,
    relation: outcome.relation,
    confidenceBefore,
    confidenceAfter,
    policies: { intent: { action: "proceed" }, detail: outcome.detail },
    previousVersionId: current?.id ?? null,
    resultVersionId,
    resolverVersion: RESOLVER_VERSION,
  });
  return { relation: outcome.relation, resultVersionId };
}
