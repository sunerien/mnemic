import type { RuntimeSalience, SalienceDetail } from "./runtime-salience.js";
import type { Candidate } from "../extraction/schema.js";
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { FeatureFlags } from "@mnemic/shared/flags";
import { z } from "zod";
import { RecallTimePointSchema } from "@mnemic/shared/memory";
import { RankFusionOptionsSchema } from "./fusion.js";
import { buildCandidateScoresQuery, type CandidateScore } from "./candidates.js";
import type { RetrievalCandidate } from "./search.js";
import type { BudgetMetadata } from "./runtime-budget.js";

// Reuse the SQL fusion contract; callers cannot override the operation's frozen flags.
const threshold = z.number().finite().min(0).max(1);
const Request = z.discriminatedUnion("mode", [
  RankFusionOptionsSchema.options[0].omit({ flags: true }).extend({ threshold }),
  RankFusionOptionsSchema.options[1].omit({ flags: true }).extend({ threshold }),
]);
export type RuntimeFusion = z.infer<typeof Request>;
export function parseRuntimeFusion(value: unknown): RuntimeFusion | undefined {
  if (value === undefined) return undefined;
  const parsed = Request.safeParse(value);
  if (!parsed.success) throw Error("INVALID_RUNTIME_FUSION_OPTIONS");
  return parsed.data;
}

/** Capture before flags/model awaits; an omitted point means server operation-entry time. */
export function captureRecallTime(value: unknown): string {
  if (value === undefined) return new Date().toISOString();
  const parsed = RecallTimePointSchema.safeParse(value);
  if (!parsed.success) throw Error("INVALID_RECALL_TIME");
  return parsed.data;
}

/** One read-only SQL statement: ranking and hydration share a single MVCC snapshot. */
export async function readFusedCandidates(
  db: Pick<PostgresJsDatabase, "execute">,
  projectId: string,
  query: string,
  flags: Readonly<FeatureFlags>,
  fusion: RuntimeFusion,
  embedding: { model: string; vector: number[] } | null,
  validAt?: string,
  decay?: RuntimeSalience,
) {
  const { threshold: _threshold, ...config } = fusion;
  const scores = buildCandidateScoresQuery({
    projectId,
    query,
    embedding,
    ...(flags.retrieval_entity ? { entityQuery: query } : {}),
    ...(validAt !== undefined ? { validAt } : {}),
    fusion: { ...config, flags },
  });
  const details = new Map<string, CandidateScore["components"]>();
  const budgetMetadata = new Map<string, BudgetMetadata>();
  const decayDetails = new Map<string, SalienceDetail>();
  if (!scores)
    return { candidates: [] as RetrievalCandidate[], details, budgetMetadata, decayDetails };
  // Pick the first recorded root before joining its source. Late-evidence side branches
  // are neither current nor closed in recorded time. A correction must not change the curve.
  const origins = decay
    ? sql`
    left join (
      select distinct on (root.belief_id) root.belief_id, root.source_observation_id
      from fused f join belief_versions anchor on anchor.id=f.belief_version_id
      join belief_versions root on root.belief_id=anchor.belief_id
      where root.supersedes_version_id is null
        and (root.id=anchor.id or root.recorded_to is not null)
      order by root.belief_id,root.recorded_from,root.id
    ) origin on origin.belief_id=b.id
    left join observations o on o.id=origin.source_observation_id
      and o.project_id=b.project_id and o.subject=b.subject and o.attribute=b.attribute
    left join messages m on m.id=o.evidence_id
    left join conversations c on c.id=m.conversation_id and c.project_id=b.project_id
  `
    : sql``;
  const age = decay
    ? sql`
    case when c.id is not null then o.type end as decay_type,
    greatest(0,extract(epoch from (${decay.asOf}::timestamptz -
      coalesce(b.last_confirmed_at,b.created_at))) / 86400)::float8 as elapsed_days,
  `
    : sql``;
  const rows = await db.execute<{
    belief_id: string;
    belief_version_id: string;
    subject: string;
    attribute: string;
    value: unknown;
    salience: number | null;
    recorded_from: string;
    decay_type: Candidate["type"] | null;
    elapsed_days: number;
    fused_score: string;
    components: CandidateScore["components"];
  }>(sql`
    with fused as (${scores})
    select b.id as belief_id,bv.id as belief_version_id,b.subject,b.attribute,bv.value,
           fused.fused_score,fused.components,b.salience::float8 as salience,
           ${age}
           to_char(bv.recorded_from at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as recorded_from
    from fused join belief_versions bv on bv.id=fused.belief_version_id
    join beliefs b on b.id=bv.belief_id and b.current_version_id=bv.id
    ${origins}
    where b.project_id=${projectId}::uuid and b.status='active' and bv.recorded_to is null
    order by fused.fused_score desc,bv.id
  `);
  const candidates = rows.map((row): RetrievalCandidate => {
    const base = Number(row.fused_score);
    const adjusted = decay?.score(base, row.decay_type, row.salience, row.elapsed_days);
    if (adjusted) decayDetails.set(row.belief_version_id, adjusted.detail);
    details.set(row.belief_version_id, row.components);
    budgetMetadata.set(row.belief_version_id, {
      salience: adjusted ? adjusted.detail.projected : row.salience,
      recordedFrom: row.recorded_from,
    });
    return {
      beliefId: row.belief_id,
      beliefVersionId: row.belief_version_id,
      subject: row.subject,
      attribute: row.attribute,
      value: row.value,
      vectorScore: row.components.find((c) => c.route === "vector")?.score ?? null,
      keywordScore: row.components.find((c) => c.route === "keyword")?.score ?? null,
      fusedScore: adjusted?.score ?? base,
      selected: false,
      reason: "below_threshold",
    };
  });
  // Stable ties keep the original SQL rank (numeric score, then UUID).
  if (decay) candidates.sort((a, b) => b.fusedScore - a.fusedScore);
  return { candidates, details, budgetMetadata, decayDetails };
}
