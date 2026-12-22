import { z } from "zod";
import {
  createSalienceDecay,
  ElapsedDaysSchema,
  SalienceSchema,
} from "../src/retrieval/salience-decay.js";

const Request = z
  .object({
    initialSalience: SalienceSchema,
    halfLifeDays: z.unknown(), // Validated once by the decay policy.
    elapsedDays: z
      .array(ElapsedDaysSchema)
      .min(1)
      .refine((days) => days.every((day, i) => i === 0 || day > days[i - 1]!)),
  })
  .strict();

export function salienceCurves(value: unknown) {
  // Limit work before Zod traverses the collection. At most 4,004 output rows.
  if (
    value &&
    typeof value === "object" &&
    "elapsedDays" in value &&
    Array.isArray(value.elapsedDays) &&
    value.elapsedDays.length > 1001
  )
    throw Error("INVALID_SALIENCE_CURVES");
  const { initialSalience, halfLifeDays, elapsedDays } = Request.parse(value);
  const decay = createSalienceDecay(halfLifeDays);
  const types = Object.entries(decay.halfLifeDays);
  const rows = elapsedDays.flatMap((day) =>
    types.map(([type, halfLife]) => ({
      elapsedDays: day,
      type,
      halfLifeDays: halfLife,
      salience: decay.project({ type, salience: initialSalience, elapsedDays: day }),
    })),
  );
  return { model: "exponential-v1", initialSalience, rows };
}

// All cells are fixed identifiers, numbers or an empty half-life for stable facts.
export function salienceCurvesCsv({
  model,
  initialSalience,
  rows,
}: ReturnType<typeof salienceCurves>) {
  const header = "model,elapsed_days,type,half_life_days,initial_salience,salience";
  const lines = rows.map(({ elapsedDays, type, halfLifeDays, salience }) =>
    [model, elapsedDays, type, halfLifeDays, initialSalience, salience].join(","),
  );
  return [header, ...lines, ""].join("\r\n");
}
