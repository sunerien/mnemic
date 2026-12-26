import { and, desc, eq, lt } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  ProfileSection,
  ProjectProfileSchema,
  type ProjectProfile,
  type ProfileHistory,
} from "@mnemic/shared";
import { resolveProfileSources } from "../beliefs/profile-source.js";
import { projectProfiles as profiles } from "../db/schema.js";

export async function readProfile(
  db: PostgresJsDatabase,
  projectId: string,
  revision?: number,
): Promise<ProjectProfile | null> {
  const [page] = await db
    .select()
    .from(profiles)
    .where(
      and(
        eq(profiles.projectId, projectId),
        revision === undefined ? undefined : eq(profiles.revision, revision),
      ),
    )
    .orderBy(desc(profiles.revision))
    .limit(1);
  if (!page)
    return revision === undefined
      ? { project_id: projectId, revision: 0, compiled_at: null, entries: [], unavailable_count: 0 }
      : null;
  const ids = ProfileSection.options.flatMap((key) => page[key]);
  const rows = await resolveProfileSources(db, projectId, ids);
  const available = new Map(rows.map((row) => [row.version_id, row]));
  const entries = ProfileSection.options.flatMap((section) =>
    page[section].flatMap((id) => {
      const row = available.get(id);
      return row ? [{ section, ...row }] : [];
    }),
  );
  return ProjectProfileSchema.parse({
    project_id: projectId,
    revision: page.revision,
    compiled_at: page.compiledAt.toISOString(),
    entries,
    unavailable_count: ids.length - entries.length,
  });
}

export async function profileHistory(
  db: PostgresJsDatabase,
  projectId: string,
  limit: number,
  before?: number,
): Promise<ProfileHistory> {
  const rows = await db
    .select({ revision: profiles.revision, compiledAt: profiles.compiledAt })
    .from(profiles)
    .where(
      and(
        eq(profiles.projectId, projectId),
        before === undefined ? undefined : lt(profiles.revision, before),
      ),
    )
    .orderBy(desc(profiles.revision))
    .limit(limit + 1);
  const versions = rows
    .slice(0, limit)
    .map((r) => ({ revision: r.revision, compiled_at: r.compiledAt.toISOString() }));
  return {
    project_id: projectId,
    versions,
    next_before: rows.length > limit ? versions.at(-1)!.revision : null,
  };
}
