import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

export type MemoryTransaction = Parameters<Parameters<PostgresJsDatabase["transaction"]>[0]>[0];

/** Same order for all durable memory commits. Provider calls must never run under this lock. */
export async function lockMemoryProject(db: MemoryTransaction, projectId: string) {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtext('mnemic.memory.tasks'), hashtext(${projectId}))`,
  );
}
