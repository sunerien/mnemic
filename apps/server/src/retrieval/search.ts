import { captureSalienceDecay, type SalienceDetail } from "./runtime-salience.js";
import { prepareRuntimeReranker, type RerankerDetail } from "./runtime-reranker.js";
import { budgetReadTimeContext } from "./read-time-budget.js";
import { captureReadTimeBinding } from "./runtime-read-time.js";
import { buildReadTimeContext } from "./read-time-context.js";
import { captureFeatureFlags } from "../flags/runtime.js";
import { captureRecallTime, parseRuntimeFusion, readFusedCandidates } from "./runtime-fusion.js";
import { buildEntityScoresQuery } from "./entity-scores.js";
import { buildValidTimeFilter, type CandidateScore } from "./candidates.js";
import {
  budgetShortlist,
  parseRuntimeMemoryBudget,
  type BudgetMetadata,
} from "./runtime-budget.js";
import { embed } from "ai";
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { uuidv7 } from "uuidv7";
import { retrievalTraces } from "../db/schema.js";
import { resolveModel, type ResolveOptions } from "../providers/slots.js";

// A0 融合权重与拒答阈值（校准归 #12 评测平台，勿分散硬编码）
export const VECTOR_WEIGHT = 0.7;
export const KEYWORD_WEIGHT = 0.3;
export const DEFAULT_TOP_K = 5;
export const ABSTAIN_THRESHOLD = 0.3;
/** 读时强化幅度（受控实验例外，仅 reinforce 开启时生效；校准归 #12） */
export const REINFORCE_BOOST = 0.05;

export interface RetrievalCandidate {
  beliefId: string;
  beliefVersionId: string;
  subject: string;
  attribute: string;
  value: unknown;
  vectorScore: number | null;
  keywordScore: number | null;
  fusedScore: number;
  selected: boolean;
  reason: "top_k" | "below_topk" | "below_threshold";
}

export interface RetrieveResult {
  /** Alternative answer context. Candidates and top-level abstention still describe ranked anchors. */
  readTimeContext?:
    | Awaited<ReturnType<typeof buildReadTimeContext>>
    | ReturnType<typeof budgetReadTimeContext>["context"];
  /** 入选候选（selected=true，Top-K）；拒答时为空 */
  candidates: RetrievalCandidate[];
  abstained: boolean;
  traceId: string;
}

export interface RetrieveOptions extends ResolveOptions {
  /** Explicit decay experiment. Requires fusion and a trusted flags snapshot. */
  salienceDecay?: unknown;
  /** Trusted isolated experiment; requires fusion + explicit snapshot. Never HTTP input. */
  readTimeResolution?: unknown;
  /** Trusted internal experiment, requires its own threshold; not accepted from HTTP bodies. */
  fusion?: unknown;
  /** Trusted evaluation only. Never grade keyword fallback as an enabled vector route. */
  requireQueryEmbedding?: boolean;
  /** Trusted explicit Score API experiment; requires fusion, snapshot and admission. Never HTTP input. */
  reranker?: unknown;
  /** Trusted persisted source: {} selects earliest configured capability; never HTTP input. */
  rerankerProvider?: unknown;
  /** Trusted UTC time override; HTTP remains query-only. Ignored when retrieval_time is off. */
  validAt?: unknown;
  /** Trusted final-chat tokenizer + memory-block budget; requires explicit fusion. Never HTTP input. */
  memoryBudget?: unknown;
  /** 显式手动召回的 embedding 时间预算；不改变普通调用方的默认重试。 */
  signal?: AbortSignal;
  topK?: number;
  /** 拒答阈值（默认 ABSTAIN_THRESHOLD；#12/#22 实验配置可调） */
  threshold?: number;
  /** 读时强化实验钩子（#22 消融开关，默认关闭；env MNEMIC_READ_REINFORCE=1 也可开） */
  reinforce?: boolean;
}

/**
 * 两路混合检索（#6）：语义向量（pgvector cosine）+ tsvector 关键词，加权融合取 Top-K。
 * 证据不足 → 拒答标记；每次检索落 retrieval_traces（只存 ID 与得分）。
 * 读取路径默认不改变任何强度字段（决策 6）；reinforce 开启为受控实验例外并入 trace。
 */
export async function retrieve(
  db: PostgresJsDatabase,
  masterKey: Buffer,
  projectId: string,
  query: string,
  options: RetrieveOptions = {},
): Promise<RetrieveResult> {
  const topK = options.topK ?? DEFAULT_TOP_K;
  const requireQueryEmbedding = options.requireQueryEmbedding === true;
  const fusion = parseRuntimeFusion(options.fusion);
  const salience = captureSalienceDecay(options, fusion !== undefined);
  const readTimeSnapshot = captureReadTimeBinding(options, fusion !== undefined, topK);
  const readTimeSignal = options.signal;
  const capturedTime = captureRecallTime(options.validAt);
  const legacyThreshold = options.threshold ?? ABSTAIN_THRESHOLD;
  const memoryBudget = parseRuntimeMemoryBudget(options.memoryBudget, fusion !== undefined);
  if (
    fusion &&
    (options.threshold !== undefined || !Number.isInteger(topK) || topK < 1 || topK > 200)
  )
    throw Error("INVALID_RUNTIME_FUSION_OPTIONS");
  const reranker = prepareRuntimeReranker(db, projectId, options, fusion, masterKey);
  const flagsSnapshot = await captureFeatureFlags(
    db,
    {
      ...options,
      ...(readTimeSnapshot ? { flagsSnapshot: readTimeSnapshot } : {}),
    },
    {
      decay: salience !== undefined,
      reranker: reranker !== undefined,
      readTimeResolution: readTimeSnapshot !== undefined,
    },
  );
  const queryValidAt = flagsSnapshot.flags.retrieval_time ? capturedTime : null;
  const threshold = fusion?.threshold ?? legacyThreshold;
  const reinforce = flagsSnapshot.flags.read_time_reinforcement;

  const decay = flagsSnapshot.flags.decay ? salience : undefined;
  if (decay && reinforce) throw Error("INVALID_RUNTIME_SALIENCE_OPTIONS");

  // 1. 查询向量化（无 embedding 配置时降级为仅关键词路，向量路空集）
  let queryVec: number[] | null = null;
  let queryModelId: string | null = null;
  if (flagsSnapshot.flags.retrieval_vector) {
    try {
      const { model, modelId } = await resolveModel(db, masterKey, "embedding", {
        ...options,
        usageContext: {
          projectId,
          conversationId:
            options.usageContext?.projectId === projectId
              ? options.usageContext.conversationId
              : null,
          purpose: "embedding_query",
        },
      });
      queryModelId = modelId;
      queryVec = (
        await embed({
          model,
          value: query,
          ...(options.signal ? { abortSignal: options.signal, maxRetries: 0 } : {}),
        })
      ).embedding;
      // 零向量无余弦方向；错误数值也不能进入 pgvector 排序/trace。
      if (
        !queryVec.every(Number.isFinite) ||
        queryVec.every((n) => n === 0) ||
        ((fusion || requireQueryEmbedding) && queryVec.length !== 1024)
      )
        queryVec = null;
    } catch {
      queryVec = null;
    }
    if (requireQueryEmbedding && !queryVec) throw Error("QUERY_EMBEDDING_FAILED");
  }
  let all: RetrievalCandidate[];
  const entityScores = new Map<string, number>();
  let fusionDetails = new Map<string, CandidateScore["components"]>();
  let decayDetails = new Map<string, SalienceDetail>();
  let budgetMetadata = new Map<string, BudgetMetadata>();
  if (fusion) {
    const result = await readFusedCandidates(
      db,
      projectId,
      query,
      flagsSnapshot.flags,
      fusion,
      queryVec && queryModelId !== null ? { model: queryModelId, vector: queryVec } : null,
      queryValidAt ?? undefined,
      decay,
    );
    all = result.candidates;
    decayDetails = result.decayDetails;
    fusionDetails = result.details;
    for (const [id, components] of fusionDetails) {
      const entity = components.find((c) => c.route === "entity");
      if (entity) entityScores.set(id, entity.score);
    }
    budgetMetadata = result.budgetMetadata;
  } else {
    // 向量字面量占位：queryVec 为 null 时 vec CTE 零行（where false），
    // 占位用单位向量——零向量会使 cosine 距离产生 NaN，必须避开
    const vecLiteral = `[${(queryVec ?? [1, ...new Array(1023).fill(0)]).join(",")}]`;

    const entityQuery = flagsSnapshot.flags.retrieval_entity
      ? buildEntityScoresQuery(projectId, { query }, 200)
      : sql`select null::uuid as belief_version_id,null::float8 as score where false`;
    // Entity augmentation takes the best of the existing two-route score and entity fraction.
    // This opt-in heuristic is not RRF; explicit fusion retains its own coefficients/threshold.
    const baseScore = sql`(${VECTOR_WEIGHT} * coalesce(vec.vscore, 0) + ${KEYWORD_WEIGHT} * coalesce(kwn.kscore, 0))`;
    // 2. 原加权融合；实体开关开启时独立召回并取最佳路分，校准归 #12。
    const rows = await db.execute(sql`
    with eligible as (
      select b.id as belief_id, bv.id as version_id, bv.id as belief_version_id, bv.source_observation_id, b.subject, b.attribute, bv.value
      from beliefs b
      join belief_versions bv on bv.id = b.current_version_id and bv.belief_id = b.id
      where b.project_id = ${projectId} and b.status = 'active'
        ${queryValidAt !== null ? sql`and bv.recorded_to is null` : sql``}
        ${buildValidTimeFilter(queryValidAt)}
    ), raw_vec as (
      select me.belief_version_id as version_id,
             1 - (me.embedding <=> ${vecLiteral}::vector) as vscore
      from memory_embeddings me
      join eligible e on e.version_id = me.belief_version_id
      where ${queryVec !== null}
    ), vec as (
      -- 重试/REEMBED 可产生多行：每版本只取最佳有限分。
      -- PG 的 NaN 大于所有正常数，必须在 max 之前剔除，不能聚合后才过滤。
      select version_id, max(vscore) filter (
        where vscore > '-Infinity'::float8 and vscore < 'Infinity'::float8
      ) as vscore
      from raw_vec group by version_id
    ), kw as (
      select e.version_id,
             ts_rank(to_tsvector('simple', e.value::text), plainto_tsquery('simple', ${query})) as kscore
      from eligible e
      where ${flagsSnapshot.flags.retrieval_keyword} and to_tsvector('simple', e.value::text) @@ plainto_tsquery('simple', ${query})
    ), kwn as (
      -- ts_rank 原始值（~0.01-0.1）与 cosine（0~1）量级悬殊，按本查询内最大值归一
      -- 使两路可加权融合；本查询零命中时 CTE 为空集，不受影响
      select version_id, kscore / nullif(max(kscore) over (), 0) as kscore from kw
    )
    , entity_scores as (${entityQuery})
    select e.belief_id, e.version_id, e.subject, e.attribute, e.value,
           vec.vscore, kwn.kscore, entity_scores.score as escore,
           ${flagsSnapshot.flags.retrieval_entity ? sql`greatest(${baseScore},coalesce(entity_scores.score,0))` : baseScore} as fused
    from eligible e
    left join vec on vec.version_id = e.version_id
    left join kwn on kwn.version_id = e.version_id
    left join entity_scores on entity_scores.belief_version_id = e.version_id
    where vec.vscore is not null or kwn.kscore is not null or entity_scores.score is not null
    order by fused desc, e.version_id
  `);

    all = rows.map((r): RetrievalCandidate => {
      if (r.escore !== null) entityScores.set(r.version_id as string, Number(r.escore));
      const vectorScore = r.vscore === null ? null : Number(r.vscore);
      const keywordScore = r.kscore === null ? null : Number(r.kscore);
      return {
        beliefId: r.belief_id as string,
        beliefVersionId: r.version_id as string,
        subject: r.subject as string,
        attribute: r.attribute as string,
        value: r.value,
        vectorScore,
        keywordScore,
        fusedScore: Number(r.fused),
        selected: false,
        reason: "below_threshold",
      };
    });
  }

  // 3. 拒答判定：零命中或最高融合分低于阈值
  let abstained = all.length === 0 || all[0]!.fusedScore < threshold;
  let rerankerDetails = new Map<string, RerankerDetail>();
  if (flagsSnapshot.flags.reranker && reranker) {
    const ranked = await reranker.run(all, query, abstained);
    all = ranked.candidates;
    rerankerDetails = ranked.details;
  }
  all.forEach((c, i) => {
    c.selected = !abstained && i < topK;
    c.reason = c.selected ? "top_k" : abstained ? "below_threshold" : "below_topk";
  });
  let selected = all.filter((c) => c.selected);
  const budgetDetails = new Map<
    string,
    { maxTokens: number; tokenCount: number; contextPosition: number | null }
  >();
  const budgetDiscarded = new Set<string>();
  if (memoryBudget && !flagsSnapshot.flags.read_time_resolution) {
    const before = selected;
    const result = budgetShortlist(before, budgetMetadata, memoryBudget);
    selected = result.selected;
    const positions = new Map(selected.map((c, i) => [c.beliefVersionId, i + 1]));
    for (const c of before) {
      const position = positions.get(c.beliefVersionId) ?? null;
      c.selected = position !== null;
      if (!c.selected) {
        c.reason = "below_topk";
        budgetDiscarded.add(c.beliefVersionId);
      }
      budgetDetails.set(c.beliefVersionId, {
        maxTokens: memoryBudget.maxTokens,
        tokenCount: result.packed.tokenCount,
        contextPosition: position,
      });
    }
    abstained = abstained || selected.length === 0;
  }
  const replayedContext = flagsSnapshot.flags.read_time_resolution
    ? await buildReadTimeContext(
        db,
        {
          projectId,
          anchors: selected.map((c) => ({
            beliefId: c.beliefId,
            beliefVersionId: c.beliefVersionId,
          })),
          authorityEnabled: flagsSnapshot.flags.authority_resolution,
        },
        readTimeSignal,
      )
    : undefined;
  const replayBudget =
    replayedContext && memoryBudget
      ? budgetReadTimeContext(replayedContext, budgetMetadata, memoryBudget)
      : undefined;
  const readTimeContext = replayBudget?.context ?? replayedContext;
  const replayPositions = new Map(
    readTimeContext?.memories.map((m, i) => [m.provenance.anchorVersionId, i + 1]),
  );
  const readTimeDetails = new Map(
    selected.map((c, i) => {
      const outcome = readTimeContext?.outcomes[i];
      const memory = replayedContext?.memories.find(
        (m) => m.provenance.anchorVersionId === c.beliefVersionId,
      );
      return [
        c.beliefVersionId,
        outcome
          ? {
              status: outcome.status,
              observationId: memory?.provenance.observationId ?? null,
              evidenceId: memory?.provenance.evidenceId ?? null,
              decisions: outcome.decisions,
              ...(outcome.status === "budget_discarded" ? { reason: "token_budget" } : {}),
              ...(replayBudget && memory && memoryBudget
                ? {
                    memoryBudget: {
                      maxTokens: memoryBudget.maxTokens,
                      tokenCount: replayBudget.packed.tokenCount,
                      contextPosition: replayPositions.get(c.beliefVersionId) ?? null,
                    },
                  }
                : {}),
            }
          : undefined,
      ] as const;
    }),
  );
  // Legacy budget order follows its context; replay keeps anchor ranks and records separate positions.
  const traceOrder =
    memoryBudget && !replayedContext ? [...selected, ...all.filter((c) => !c.selected)] : all;

  // 4. trace 落库（只存 ID 与得分，不存内容快照；开关状态入 trace）
  if (flagsSnapshot.flags.reranker) reranker?.check();
  if (readTimeContext && readTimeSignal?.aborted) throw Error("READ_TIME_CONTEXT_ABORTED");
  const traceId = uuidv7();
  await db.insert(retrievalTraces).values({
    id: traceId,
    projectId,
    queryText: query,
    queryValidAt,
    candidates: traceOrder.map((c) => ({
      beliefVersionId: c.beliefVersionId,
      vectorScore: c.vectorScore,
      keywordScore: c.keywordScore,
      fusedScore: c.fusedScore,
      selected: c.selected,
      reason: budgetDiscarded.has(c.beliefVersionId) ? "token_budget" : c.reason,
      ...(decayDetails.has(c.beliefVersionId)
        ? { salienceDecay: decayDetails.get(c.beliefVersionId)! }
        : {}),
      ...(readTimeDetails.get(c.beliefVersionId)
        ? { readTimeResolution: readTimeDetails.get(c.beliefVersionId)! }
        : {}),
      ...(rerankerDetails.has(c.beliefVersionId)
        ? { reranker: rerankerDetails.get(c.beliefVersionId)! }
        : {}),
      ...(entityScores.has(c.beliefVersionId)
        ? {
            entityMatch: { policy: "query_labels_v1", score: entityScores.get(c.beliefVersionId)! },
          }
        : {}),
      ...(budgetDetails.has(c.beliefVersionId)
        ? { memoryBudget: budgetDetails.get(c.beliefVersionId)! }
        : {}),
      ...(fusion
        ? { rankFusion: { ...fusion, components: fusionDetails.get(c.beliefVersionId)! } }
        : {}),
    })),
    abstained,
    reinforceEnabled: reinforce,
    flagsSnapshot,
  });

  // 5. 读时强化实验钩子（默认关闭；开启时入选 belief 的 salience 提升并落库）
  if (reinforce && selected.length > 0) {
    for (const c of selected) {
      await db.execute(sql`
        update beliefs set salience = least(1, salience + ${REINFORCE_BOOST})
        where id = ${c.beliefId}
      `);
    }
  }

  options.debugTrace?.({
    event: "memory.retrieval.completed",
    target_id: traceId,
    detail: {
      project_id: projectId,
      conversation_id:
        options.usageContext?.projectId === projectId ? options.usageContext.conversationId : null,
      matched_count: all.length,
      selected_count: selected.length,
      abstained,
      reinforce_enabled: reinforce,
    },
  });
  return {
    candidates: selected,
    abstained,
    traceId,
    ...(readTimeContext ? { readTimeContext } : {}),
  };
}
