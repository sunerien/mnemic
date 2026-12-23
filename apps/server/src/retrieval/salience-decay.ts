import { z } from "zod";
import { CandidateSchema } from "../extraction/schema.js";

const days = z.number().int().positive().safe();
export const HalfLives = z
  .object({ decision: days, preference: days, progress: days })
  .strict()
  .refine(({ decision, preference, progress }) => decision > preference && preference > progress);

export const SalienceSchema = z.number().min(0).max(1);
export const ElapsedDaysSchema = z.number().nonnegative().safe();
const Sample = z
  .object({
    type: CandidateSchema.shape.type,
    salience: SalienceSchema.nullable(),
    elapsedDays: ElapsedDaysSchema,
  })
  .strict();

/** Project from the original baseline and total age, never from a previous projection.
 * Callers handle validity windows and supply the time since creation or confirmation.
 */
export function createSalienceDecay(config: unknown) {
  const parsed = HalfLives.safeParse(config);
  if (!parsed.success) throw Error("INVALID_SALIENCE_HALF_LIVES");
  const halfLifeDays = Object.freeze({ fact: null, ...parsed.data });

  function project(input: unknown) {
    const sample = Sample.safeParse(input);
    if (!sample.success) throw Error("INVALID_SALIENCE_SAMPLE");
    const { type, salience, elapsedDays } = sample.data;
    const halfLife = halfLifeDays[type];
    if (halfLife === null || salience === null) return salience;
    return salience * 2 ** (-elapsedDays / halfLife);
  }
  return { halfLifeDays, project };
}
