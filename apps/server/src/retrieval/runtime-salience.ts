import { RecallTimePointSchema } from "@mnemic/shared/memory";
import { z } from "zod";
import { createSalienceDecay, HalfLives } from "./salience-decay.js";
import type { Candidate } from "../extraction/schema.js";
import type { RetrieveOptions } from "./search.js";

export const SalienceParameters = z
  .object({
    halfLifeDays: HalfLives.readonly(),
    weight: z.number().positive().max(1),
  })
  .strict();

const Policy = SalienceParameters.extend({ asOf: RecallTimePointSchema });

/** Capture the recording clock independently of validAt. */
export function captureSalienceDecay(options: RetrieveOptions, hasFusion: boolean) {
  if (options.salienceDecay === undefined) return undefined;
  const parsed = Policy.safeParse(options.salienceDecay);
  if (!parsed.success || !hasFusion || !options.flagsSnapshot)
    throw Error("INVALID_RUNTIME_SALIENCE_OPTIONS");
  const { asOf, weight, halfLifeDays } = parsed.data;
  const decay = createSalienceDecay(halfLifeDays);
  return {
    asOf,
    score(
      baseScore: number,
      type: Candidate["type"] | null,
      salience: number | null,
      elapsedDays: number,
    ) {
      if (!type) throw Error("INVALID_SALIENCE_SOURCE");
      const projected = decay.project({ type, salience, elapsedDays });
      // At full weight, subtracting a penalty would round tiny positive scores to zero.
      // Losing strength must also move negative cosine scores away from zero.
      const strength = projected ?? 0;
      const score =
        baseScore >= 0
          ? baseScore * (1 - weight + weight * strength)
          : baseScore * (1 + weight * (1 - strength));
      return {
        score,
        detail: {
          asOf,
          weight,
          baseScore,
          elapsedDays,
          halfLifeDays: decay.halfLifeDays[type],
          projected,
        },
      };
    },
  };
}

export type RuntimeSalience = NonNullable<ReturnType<typeof captureSalienceDecay>>;
export type SalienceDetail = ReturnType<RuntimeSalience["score"]>["detail"];
