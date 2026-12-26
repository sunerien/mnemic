import { z } from "zod";

export const ProfileSection = z.enum(["stack", "progress", "issues", "other"]);
const revision = z.number().int().min(1).max(2147483647);
const time = z.string().datetime();
export const ProjectProfileSchema = z
  .object({
    project_id: z.string().uuid(),
    revision: revision.or(z.literal(0)),
    compiled_at: time.nullable(),
    unavailable_count: z.number().int().nonnegative(),
    entries: z.array(
      z
        .object({
          section: ProfileSection,
          belief_id: z.string().uuid(),
          version_id: z.string().uuid(),
          subject: z.string(),
          attribute: z.string(),
          value: z.unknown().refine((v) => v !== undefined),
        })
        .strict(),
    ),
  })
  .strict();
export const ProfileHistorySchema = z
  .object({
    project_id: z.string().uuid(),
    versions: z.array(z.object({ revision, compiled_at: time }).strict()).max(50),
    next_before: revision.nullable(),
  })
  .strict();
export type ProjectProfile = z.infer<typeof ProjectProfileSchema>;
export type ProfileHistory = z.infer<typeof ProfileHistorySchema>;
