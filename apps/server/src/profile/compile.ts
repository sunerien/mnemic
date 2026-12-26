import { desc, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { uuidv7 } from "uuidv7";
import { takeProfileSources } from "../beliefs/profile-source.js";
import { lockMemoryProject } from "../db/memory-lock.js";
import { projectProfiles } from "../db/schema.js";
import { completeTaskWith } from "../tasks/repository.js";
import type { TaskHandler } from "../tasks/worker.js";

function section(attribute: string, type: string | null) {
  if (/待办|待解决|未解决|开放问题|阻塞|^(?:open[ _-]?issues?|todos?|blockers?)$/i.test(attribute))
    return "issues";
  if (type === "progress" || /进度|进展|里程碑|^(?:progress|milestone|status)$/i.test(attribute))
    return "progress";
  if (
    /技术栈|数据库|框架|语言|运行时|^(?:tech[ _-]?stack|stack|database|db|language|framework|runtime|frontend|backend)$/i.test(
      attribute,
    )
  )
    return "stack";
  return "other";
}

export function compileProfile(db: PostgresJsDatabase): TaskHandler {
  return async (task, context) => {
    if (task.type !== "COMPILE_PROFILE") throw Error("invalid profile task");
    const { projectId } = task;
    await db.transaction(async (tx) => {
      await lockMemoryProject(tx, projectId);
      await completeTaskWith(tx, task, async (owned) => {
        context.checkpoint();
        const sources = await takeProfileSources(owned, projectId);
        if (sources) {
          const groups = {
            stack: [] as string[],
            progress: [] as string[],
            issues: [] as string[],
            other: [] as string[],
          };
          for (const row of sources) groups[section(row.attribute, row.type)].push(row.id);
          const [last] = await owned
            .select({ revision: projectProfiles.revision })
            .from(projectProfiles)
            .where(eq(projectProfiles.projectId, projectId))
            .orderBy(desc(projectProfiles.revision))
            .limit(1);
          await owned
            .insert(projectProfiles)
            .values({ id: uuidv7(), projectId, revision: (last?.revision ?? 0) + 1, ...groups });
        }
        context.checkpoint();
      });
    });
  };
}
