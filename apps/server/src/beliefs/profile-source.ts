import { and, asc, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { MemoryTransaction } from "../db/memory-lock.js";
import { beliefs, beliefVersions, beliefDeletions, observations } from "../db/schema.js";

export async function dirtyProfileProjects(
  db: PostgresJsDatabase,
  projectId?: string,
  after?: string,
) {
  const rows = await db.execute<{ project_id: string }>(sql`
 select project_id from (
   select project_id from beliefs where is_profile and profile_dirty
   union select project_id from belief_deletions where profile_dirty
 ) dirty where true
 ${projectId ? sql`and project_id=${projectId}` : sql``}
 ${after ? sql`and project_id>${after}` : sql``}
 order by project_id limit 100`);
  return rows.map((r) => r.project_id);
}

// Claim dirty rows before reading: a concurrent writer either precedes this update
// or sets the flag again. Never bulk-clear flags after taking the snapshot.
export async function takeProfileSources(tx: MemoryTransaction, projectId: string) {
  const changed = await tx
    .update(beliefs)
    .set({ profileDirty: false })
    .where(
      and(
        eq(beliefs.projectId, projectId),
        eq(beliefs.isProfile, true),
        eq(beliefs.profileDirty, true),
      ),
    )
    .returning({ id: beliefs.id });
  const removed = await tx
    .update(beliefDeletions)
    .set({ profileDirty: false })
    .where(and(eq(beliefDeletions.projectId, projectId), eq(beliefDeletions.profileDirty, true)))
    .returning({ id: beliefDeletions.beliefId });
  if (!changed.length && !removed.length) return null;
  return tx
    .select({ id: beliefVersions.id, attribute: beliefs.attribute, type: observations.type })
    .from(beliefs)
    .innerJoin(
      beliefVersions,
      and(eq(beliefVersions.id, beliefs.currentVersionId), eq(beliefVersions.beliefId, beliefs.id)),
    )
    .leftJoin(
      observations,
      and(
        eq(observations.id, beliefVersions.sourceObservationId),
        eq(observations.projectId, projectId),
      ),
    )
    .where(
      and(
        eq(beliefs.projectId, projectId),
        eq(beliefs.isProfile, true),
        eq(beliefs.status, "active"),
      ),
    )
    .orderBy(asc(beliefs.subject), asc(beliefs.attribute));
}

// Version IDs are references, not authority. Do not fall back to the current
// value when a published version is gone, or expose an inactive belief.
export async function resolveProfileSources(
  db: PostgresJsDatabase,
  projectId: string,
  ids: string[],
) {
  if (!ids.length) return [];
  return db
    .select({
      belief_id: beliefs.id,
      version_id: beliefVersions.id,
      subject: beliefs.subject,
      attribute: beliefs.attribute,
      value: beliefVersions.value,
    })
    .from(beliefVersions)
    .innerJoin(beliefs, eq(beliefVersions.beliefId, beliefs.id))
    .where(
      and(
        eq(beliefs.projectId, projectId),
        eq(beliefs.isProfile, true),
        eq(beliefs.status, "active"),
        sql`${beliefVersions.id} = any(${sql.param(ids)}::uuid[])`,
      ),
    );
}
