import { captureFeatureFlags } from "../flags/runtime.js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { and, eq, sql } from "drizzle-orm";
import { conversations, messages } from "../db/schema.js";
import { extractCandidates, type ExtractionResult } from "../extraction/extractor.js";
import type { McpDecision } from "@mnemic/shared";
import { processCandidate } from "../gate/pipeline.js";
import { ingestCandidate, type IngestRoute, type IndexEmbeddingArgs } from "../ingest/ingest.js";
import { resolveModel, type ResolveOptions } from "../providers/slots.js";
import { indexBeliefVersion } from "../retrieval/embed.js";
import { attachAuthority } from "../extraction/authority.js";
import { SOURCE_BY_CHANNEL, type EvidenceChannel } from "./attachments.js";

export interface WritebackArgs {
  projectId: string;
  /** 待提取文本（单条消息或会话全量转写） */
  text: string;
  /** Provenance 锚点：候选 Observation 的 evidence_id（消息 ID） */
  evidenceId: string;
  /** Trusted caller channel, never inferred from model output or raw text. */
  channel?: EvidenceChannel;
}

export interface WritebackResult {
  extracted: number;
  /** 按四路分流统计 */
  routes: Record<IngestRoute, number>;
  /** Gate 判 PENDING 的数量（已落 pending_candidates） */
  pending: number;
  /** Gate 判 SKIP 的数量 */
  skipped: number;
  degraded: boolean;
}

/**
 * 兼容库调用的旧进程内提取认领（#7，决策 6）：原子置 extracted_at，返回 true 表示认领成功。
 * 同一句话绝不重复提取——单条路径与 commit 批提取都先认领再提取，竞态下只有一方成功。
 * 认领后失败不重试；正式服务已改用 #21 outbox，仅成功后才写 extracted_at。
 */
export async function claimMessageForExtraction(
  db: PostgresJsDatabase,
  messageId: string,
): Promise<boolean> {
  const rows = await db.execute(
    sql`update messages set extracted_at = now() where id = ${messageId} and extracted_at is null returning id`,
  );
  return rows.length > 0;
}

/**
 * 完整写入路径复用（#7 → #4→#15→#16）：提取 → Gate（脱敏/判定）→ 去重分流 → Resolver，
 * 新版本经 #6 钩子索引 embedding。提取降级或模型未配置时静默降级（返回 degraded），
 * 绝不让后台写记忆失败影响对话主链路。
 */
export async function runExtractionWriteback(
  db: PostgresJsDatabase,
  masterKey: Buffer,
  args: WritebackArgs,
  options: ResolveOptions = {},
): Promise<WritebackResult> {
  const empty: WritebackResult = {
    extracted: 0,
    routes: { created: 0, merged: 0, skipped: 0, conflict: 0 },
    pending: 0,
    skipped: 0,
    degraded: true,
  };

  const [evidence] = await db
    .select({ conversationId: conversations.id })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(eq(messages.id, args.evidenceId), eq(conversations.projectId, args.projectId)))
    .limit(1);
  if (!evidence) throw new Error("invalid extraction usage scope");
  const scoped: ResolveOptions = {
    ...options,
    flagsSnapshot: await captureFeatureFlags(db, options, { operation: "memory_write" }),
    debugEvidenceId: args.evidenceId,
    usageContext: {
      projectId: args.projectId,
      conversationId: evidence.conversationId,
      purpose: "extraction",
    },
  };
  let phase: "extraction" | "gate" | "ingest" = "extraction";
  try {
    const { model } = await resolveModel(db, masterKey, "extraction", scoped);
    const extraction = await extractCandidates(model, args.text);
    options.debugTrace?.({
      event: "memory.extraction.completed",
      target_id: args.evidenceId,
      detail: {
        project_id: args.projectId,
        conversation_id: evidence.conversationId,
        attempts: extraction.attempts,
        candidates_count: extraction.candidates.length,
        dropped_count: extraction.droppedCount,
        degraded: extraction.degraded,
      },
    });
    if (extraction.degraded) return empty;

    phase = "ingest";
    return await applyExtraction(
      db,
      args,
      evidence.conversationId,
      extraction,
      scoped,
      (a) => indexBeliefVersion(db, masterKey, a, scoped),
      (next) => {
        phase = next;
      },
    );
  } catch (error) {
    options.debugTrace?.({
      event: "memory.write.failed",
      target_id: args.evidenceId,
      detail: { project_id: args.projectId, conversation_id: evidence.conversationId, phase },
    });
    throw error;
  }
}

/** Shared DB-only business pipeline; durable workers buffer trace events until transaction commit. */
export async function applyExtraction(
  db: PostgresJsDatabase,
  args: WritebackArgs,
  conversationId: string,
  extraction: ExtractionResult,
  scoped: ResolveOptions,
  indexEmbedding: (args: IndexEmbeddingArgs) => Promise<void>,
  onPhase?: (phase: "gate" | "ingest") => void,
  onDecision?: (decision: McpDecision) => void,
): Promise<WritebackResult> {
  const flagsSnapshot = await captureFeatureFlags(db, scoped, { operation: "memory_write" });
  const result: WritebackResult = {
    routes: { created: 0, merged: 0, skipped: 0, conflict: 0 },
    pending: 0,
    skipped: 0,
    extracted: extraction.candidates.length,
    degraded: false,
  };
  for (const extracted of extraction.candidates) {
    const candidate = args.channel
      ? attachAuthority({ ...extracted, source_type: SOURCE_BY_CHANNEL[args.channel] })
      : extracted;
    onPhase?.("gate");
    const gate = await processCandidate(db, args.projectId, candidate, args.evidenceId, {
      flagsSnapshot,
    });
    scoped.debugTrace?.({
      event: "memory.gate.decided",
      target_id: args.evidenceId,
      detail: {
        project_id: args.projectId,
        conversation_id: conversationId,
        decision: gate.decision,
        ...(gate.decision === "PENDING" ? { pending_id: gate.pendingId } : {}),
      },
    });
    if (gate.decision === "SKIP") {
      onDecision?.({ decision: "SKIP" });
      result.skipped += 1;
      continue;
    }
    if (gate.decision === "PENDING") {
      onDecision?.({ decision: "PENDING", pending_id: gate.pendingId });
      result.pending += 1;
      continue;
    }
    onPhase?.("ingest");
    const ingested = await ingestCandidate(db, args.projectId, gate.candidate, args.evidenceId, {
      indexEmbedding,
      flagsSnapshot,
    });
    onDecision?.({
      decision: "WRITE",
      route: ingested.route,
      observation_id: ingested.observationId,
      belief_id: ingested.beliefId,
    });
    result.routes[ingested.route] += 1;
    scoped.debugTrace?.({
      event: "memory.write.completed",
      target_id: args.evidenceId,
      detail: {
        project_id: args.projectId,
        conversation_id: conversationId,
        route: ingested.route,
        observation_id: ingested.observationId,
        belief_id: ingested.beliefId,
        relation: ingested.relation,
      },
    });
  }
  return result;
}
