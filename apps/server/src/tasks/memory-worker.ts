import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { ResolveOptions } from "../providers/slots.js";
import { createMemoryTaskHandlers } from "./memory-handlers.js";
import { recoverExtractionTasks } from "./extraction-outbox.js";
import { TaskWorker, type WorkerOptions } from "./worker.js";
import { dirtyProfileProjects } from "../beliefs/profile-source.js";
import { compileProfile } from "../profile/compile.js";
import { createPeriodicScheduler } from "./scheduler.js";
export type ExtractionQueueOptions = Pick<
  WorkerOptions,
  "projectId" | "concurrency" | "leaseMs" | "heartbeatMs" | "pollMs" | "taskTimeoutMs"
>;
export function createMemoryWorker(
  db: PostgresJsDatabase,
  key: Buffer | undefined,
  settings: ExtractionQueueOptions,
  options: ResolveOptions,
  logger: NonNullable<WorkerOptions["logger"]>,
) {
  const snapshot = { ...settings };
  let nextRecovery = 0;
  const everyMs = 5000;
  let nextScan = 0,
    after: string | undefined;
  return new TaskWorker({
    db,
    ...snapshot,
    handlers: {
      ...(key ? createMemoryTaskHandlers(db, key, options) : {}),
      COMPILE_PROFILE: compileProfile(db),
    },
    logger,
    beforePoll: async (signal) => {
      if (performance.now() >= nextScan) {
        nextScan = performance.now() + everyMs;
        try {
          const projects = await dirtyProfileProjects(db, snapshot.projectId, after);
          after = projects.length === 100 ? projects.at(-1) : undefined;
          await createPeriodicScheduler(
            db,
            projects.map((projectId) => ({ projectId, name: "profile", everyMs })),
            () => logger.warn("profile scheduling failed"),
          )(signal);
        } catch {
          logger.warn("profile scheduling failed");
        }
      }
      if (!key || signal.aborted || performance.now() < nextRecovery) return;
      const count = await recoverExtractionTasks(db, {
        ...(snapshot.projectId ? { projectId: snapshot.projectId } : {}),
        signal,
      });
      nextRecovery = performance.now() + (count === 100 ? 0 : 30000);
    },
  });
}
