import { and, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";
import { writePlatformAudit } from "../audit/events.js";
import { lockMemoryProject } from "../db/memory-lock.js";
import { beliefDeletions, beliefs, beliefVersions } from "../db/schema.js";
import { retireGroupObservations } from "../ingest/retirement.js";
import { deleteResolutionHistory } from "../resolver/trace-writer.js";
import { deleteBeliefEmbeddings } from "../retrieval/embed.js";

const id = z.string().uuid().toLowerCase();
const scope = z.object({ projectId: id, beliefId: id, confirm: z.literal(true) }).strict();

/** The caller authenticates the operator. Enforce explicit confirmation again at the transaction boundary. */
export async function hardDeleteBelief(
  db: PostgresJsDatabase,
  input: unknown,
): Promise<"deleted" | "not_found"> {
  const parsed = scope.safeParse(input);
  if (!parsed.success) throw Error("INVALID_HARD_DELETE");
  const { projectId, beliefId } = parsed.data;
  return db.transaction(async (tx) => {
    // Same lock order as durable EXTRACT and REEMBED. The row lock also serializes
    // corrections and status transitions, including a concurrent restore.
    await lockMemoryProject(tx, projectId);
    const target = and(eq(beliefs.id, beliefId), eq(beliefs.projectId, projectId));
    const [belief] = await tx
      .select({ profile: beliefs.isProfile })
      .from(beliefs)
      .where(target)
      .for("update");
    if (!belief) return "not_found";

    await tx.insert(beliefDeletions).values({ beliefId, projectId, profileDirty: belief.profile });
    await tx.execute(sql`insert into retired_belief_versions(version_id,belief_id)
     select id,belief_id from belief_versions where belief_id=${beliefId}`);
    await retireGroupObservations(tx, projectId, beliefId);
    await deleteResolutionHistory(tx, projectId, beliefId);
    await deleteBeliefEmbeddings(tx, projectId, beliefId);

    // Break the current-version FK, then remove the entire self-referencing chain
    // in one statement. A reference outside the scoped graph must abort the purge.
    await tx.update(beliefs).set({ currentVersionId: null }).where(target);
    await tx.delete(beliefVersions).where(eq(beliefVersions.beliefId, beliefId));
    const removed = await tx.delete(beliefs).where(target).returning({ id: beliefs.id });
    if (removed.length !== 1) throw Error("INCOMPLETE_HARD_DELETE");
    await writePlatformAudit(tx, {
      actor: "server",
      action: "belief.hard_delete",
      target: beliefId,
      decision: "deleted",
      meta: { version: 1, project_id: projectId },
    });
    return "deleted";
  });
}
