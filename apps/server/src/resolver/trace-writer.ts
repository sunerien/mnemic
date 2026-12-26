import { createFeatureFlagSnapshot } from "@mnemic/shared/flags";
import type { MemoryTransaction } from "../db/memory-lock.js";
import { and, asc, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import { assertionIntentEnum, providerConfigs, resolutionTraces } from "../db/schema.js";
import { selectSlotProvider } from "../providers/selection.js";
import type { PolicyOutcome } from "./policies.js";
import type { ResolutionTraceRecord, ResolutionTraceWriter } from "./types.js";

// #11: Zod projects a fresh object at every level. Only keep timestamps in the
// exact form produced by decideRelation, including extended ISO years.
const decisionTime = z.string().refine((value) => new Date(value).toJSON() === value);
const decisionDetail = z.object({
  authority: z.object({
    incoming: z.number().int(),
    current: z.number().int(),
    verdict: z.enum(["higher", "lower", "equal"]),
  }),
  temporal: z.object({
    incomingValidFrom: decisionTime,
    currentValidFrom: decisionTime,
    late: z.boolean(),
    currentClosed: z.boolean(),
  }),
  conflict: z.object({ valueRelation: z.enum(["equal", "extend", "conflict"]) }),
  reason: z.enum(["authority", "temporal", "late_evidence", "equivalent", "contained"]).nullable(),
}) satisfies z.ZodType<PolicyOutcome["detail"]>;

const policyDecision = z.union([
  z.object({ intent: z.object({ action: z.literal("proceed") }), detail: decisionDetail }),
  z.object({
    intent: z.object({
      action: z.enum(["ignore", "retract"]),
      intent: z.enum(assertionIntentEnum.enumValues),
    }),
  }),
]);

/**
 * resolution_traces 落库 writer（#18）。
 * model_snapshot（§11 实验锁定）：落库时从 provider_configs 现查 extraction 槽位
 * （provider + model 名称/版本）；未配置时记 null。温度由提取侧常量锁定（#12 校准）。
 */
export class DbResolutionTraceWriter implements ResolutionTraceWriter {
  constructor(private db: PostgresJsDatabase) {}

  async write(record: ResolutionTraceRecord): Promise<void> {
    await this.db.insert(resolutionTraces).values({
      id: uuidv7(),
      projectId: record.projectId,
      beliefId: record.beliefId,
      observationId: record.observationId,
      previousVersionId: record.previousVersionId,
      resultVersionId: record.resultVersionId,
      relation: record.relation,
      confidenceBefore: record.confidenceBefore === null ? null : String(record.confidenceBefore),
      confidenceAfter: record.confidenceAfter === null ? null : String(record.confidenceAfter),
      // Project before awaiting provider selection. Keep the trace and its IDs
      // even when the supplied decision cannot be represented safely.
      policies: policyDecision.safeParse(record.policies).data ?? {},
      flagsSnapshot: record.flagsSnapshot ? createFeatureFlagSnapshot(record.flagsSnapshot) : null,
      resolverVersion: record.resolverVersion,
      modelSnapshot: await loadModelSnapshot(this.db),
    });
  }
}

/** 提取模型快照：最早创建且配置了 extraction 槽位的 Provider（与 slots.resolveModel 同一选取规则） */
async function loadModelSnapshot(db: PostgresJsDatabase): Promise<Record<string, unknown> | null> {
  const rows = await db
    .select({ name: providerConfigs.name, models: providerConfigs.models })
    .from(providerConfigs)
    .orderBy(asc(providerConfigs.createdAt), asc(providerConfigs.id));
  const row = selectSlotProvider(rows, "extraction");
  if (!row) return null;
  const models = z.object({ extraction: z.string() }).safeParse(row.models);
  if (!models.success) return null;
  return { slot: "extraction", provider: row.name, model: models.data.extraction };
}

export async function deleteResolutionHistory(
  tx: MemoryTransaction,
  projectId: string,
  beliefId: string,
) {
  await tx
    .delete(resolutionTraces)
    .where(and(eq(resolutionTraces.projectId, projectId), eq(resolutionTraces.beliefId, beliefId)));
}
