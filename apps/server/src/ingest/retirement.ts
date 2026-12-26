import { sql } from "drizzle-orm";
import type { MemoryTransaction } from "../db/memory-lock.js";

/** Caller holds the scoped Belief lock. Include ignored and corroborating
 * observations without a version. Never reassign a previous generation. */
export async function retireGroupObservations(
  tx: MemoryTransaction,
  projectId: string,
  beliefId: string,
) {
  await tx.execute(sql`insert into retired_observations(observation_id,belief_id)
  select o.id,b.id from beliefs b join observations o
    on o.project_id=b.project_id and o.subject=b.subject and o.attribute=b.attribute
  where b.project_id=${projectId} and b.id=${beliefId}
  on conflict (observation_id) do nothing`);
}
