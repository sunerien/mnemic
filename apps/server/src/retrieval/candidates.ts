import { sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { buildEntityScoresQuery } from "./entity-scores.js";
import { buildRankFusionQuery } from "./fusion.js";
import { candidateInput, unitQueryVector } from "./candidate-input.js";
export type CandidateScore = {
  belief_version_id: string;
  fused_score: string;
  components: {
    route: "vector" | "keyword" | "entity";
    rank: number;
    score: number;
    contribution: number;
  }[];
};
const empty = sql`select null::uuid as belief_version_id,null::float8 as score where false`;
/** Null selects default expiry at one DB statement instant. A validated UTC point replaces that clock. */
export function buildValidTimeFilter(validAt: string | null): SQL {
  if (validAt === null)
    return sql`and (bv.valid_to is null or statement_timestamp() < bv.valid_to)`;
  return sql`and bv.valid_from<=${validAt}::timestamptz and (bv.valid_to is null or ${validAt}::timestamptz < bv.valid_to)`;
}

/** Project-scoped, current active version scores only. No model calls, trace writes or mutation. */
export function buildCandidateScoresQuery(value: unknown): SQL | null {
  const input = candidateInput(value),
    flags = input.fusion.flags;
  const vectorOn = flags.retrieval_vector && input.embedding !== null;
  const keywordOn = flags.retrieval_keyword && input.query.length > 0;
  const entityOn = flags.retrieval_entity && (input.entities.length > 0 || !!input.entityQuery);
  if (!vectorOn && !keywordOn && !entityOn) return null;
  const limit = input.fusion.perRouteLimit;
  let vector: SQL = empty,
    keyword: SQL = empty,
    entity: SQL = empty;
  if (vectorOn && input.embedding) {
    const literal = unitQueryVector(input.embedding.vector);
    vector = sql`select belief_version_id,max(score) as score from (
    select e.belief_version_id,1-(me.embedding <=> ${literal}::vector) as score
    from eligible e join memory_embeddings me on me.belief_version_id=e.belief_version_id
    where me.model=${input.embedding.model}
  ) raw_vector where score > '-Infinity'::float8 and score < 'Infinity'::float8
    group by belief_version_id order by score desc,belief_version_id limit ${limit}`;
  }
  if (keywordOn)
    keyword = sql`select belief_version_id,score/nullif(max(score) over(),0) as score from (
   select e.belief_version_id,ts_rank(to_tsvector('simple',e.value::text),plainto_tsquery('simple',${input.query}))::float8 as score
   from eligible e where to_tsvector('simple',e.value::text) @@ plainto_tsquery('simple',${input.query})
   order by score desc,e.belief_version_id limit ${limit}
 ) bounded_keyword`;
  if (entityOn)
    entity = buildEntityScoresQuery(
      input.projectId,
      input.entities.length > 0 ? { terms: input.entities } : { query: input.entityQuery! },
      limit,
    );
  const timeFilter = buildValidTimeFilter(flags.retrieval_time ? input.validAt! : null);
  // One SQL statement: source membership and all rank votes share one MVCC statement snapshot.
  return sql`
   with eligible as (
     select bv.id as belief_version_id,bv.value,bv.source_observation_id
     from beliefs b join belief_versions bv on bv.id=b.current_version_id and bv.belief_id=b.id
     where b.project_id=${input.projectId}::uuid and b.status='active' and bv.recorded_to is null ${timeFilter}
   ), vector_scores as (${vector}), keyword_scores as (${keyword}), entity_scores as (${entity}),
   recall_scores as (
     select belief_version_id,'vector'::text as route,score from vector_scores
     union all select belief_version_id,'keyword'::text,score from keyword_scores
     union all select belief_version_id,'entity'::text,score from entity_scores
   ) ${buildRankFusionQuery(input.fusion)}`;
}

export async function readCandidateScores(
  db: Pick<PostgresJsDatabase, "execute">,
  value: unknown,
): Promise<CandidateScore[]> {
  const query = buildCandidateScoresQuery(value);
  if (!query) return [];
  return [...(await db.execute<CandidateScore>(query))];
}
