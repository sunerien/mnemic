import { DEFAULT_FEATURE_FLAGS, createFeatureFlagSnapshot } from "@mnemic/shared/flags";
import { and, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import { beliefs, conversations, messages, projects, retrievalTraces } from "../src/db/schema.js";
import { attachAuthority } from "../src/extraction/authority.js";
import { ingestCandidate } from "../src/ingest/ingest.js";
import { noopTraceWriter } from "../src/resolver/types.js";
import { HalfLives, SalienceSchema } from "../src/retrieval/salience-decay.js";
import { retrieve } from "../src/retrieval/search.js";

const day = z.number().int().min(0).max(36500);
const Series = z
  .object({
    halfLifeDays: HalfLives,
    weight: z.number().positive().max(1),
    confirmDay: day.positive(),
    sampleDays: z.array(day).min(3).max(64),
  })
  .strict()
  .refine(
    ({ sampleDays: days, confirmDay }) =>
      days[0] === 0 &&
      days.includes(confirmDay) &&
      days.at(-1)! > confirmDay &&
      days.every((d, i) => i === 0 || d > days[i - 1]!),
  );
type SeriesInput = z.infer<typeof Series>;

export function parseSeries(value: unknown) {
  if (
    value &&
    typeof value === "object" &&
    "sampleDays" in value &&
    Array.isArray(value.sampleDays) &&
    value.sampleDays.length > 64
  )
    throw Error("INVALID_SERIES");
  return Series.parse(value);
}

const types = ["fact", "decision", "preference", "progress"] as const;
type Kind = (typeof types)[number];
const initial = { fact: 0.6, decision: 0.7, preference: 0.75, progress: 0.8 };
const fusion = {
  mode: "weighted",
  weights: { keyword: 1, vector: 0, entity: 0, time: 0 },
  threshold: 0,
};
const flags = (decay: boolean) =>
  createFeatureFlagSnapshot({
    schema_version: 1,
    revision: 0,
    flags: {
      ...DEFAULT_FEATURE_FLAGS,
      retrieval_vector: false,
      decay,
      read_time_reinforcement: false,
    },
  });

const Trace = z
  .array(
    z.object({
      beliefVersionId: z.string().uuid(),
      fusedScore: z.number().finite(),
      selected: z.literal(true),
      salienceDecay: z.object({
        asOf: z.string(),
        weight: z.number(),
        halfLifeDays: z.number().nullable(),
        elapsedDays: z.number().nonnegative().finite(),
        projected: SalienceSchema,
        baseScore: z.number().finite(),
      }),
    }),
  )
  .length(types.length);

async function measure(db: PostgresJsDatabase, input: SeriesInput) {
  const projectId = uuidv7(),
    conversationId = uuidv7();
  await db.insert(projects).values({ id: projectId, name: "salience-series" });
  await db.insert(conversations).values({ id: conversationId, projectId });

  async function write(type: Kind) {
    const evidence = uuidv7();
    await db.insert(messages).values({
      id: evidence,
      conversationId,
      speaker: "user",
      rawText: "Redis",
      msgTime: new Date(),
    });
    return ingestCandidate(
      db,
      projectId,
      attachAuthority({
        type,
        subject: type,
        attribute: "store",
        value: "Redis",
        valid_time: "2000-01-01",
        time_precision: "DAY",
        time_confidence: 1,
        assertion_intent: "ASSERT",
        source_type: "USER_EXPLICIT",
        importance: initial[type],
        confidence: 0.6,
        entities: [],
        is_profile: false,
      }),
      evidence,
      { flagsSnapshot: flags(false), traceWriter: noopTraceWriter },
    );
  }
  for (const type of types) {
    if ((await write(type)).route !== "created") throw Error("INVALID_SEED");
  }

  // recorded_at defaults to transaction_timestamp(), even in the nested Resolver.
  // Place synthetic creation relative to that instant without editing any Observation.
  await db
    .update(beliefs)
    .set({
      createdAt: sql`transaction_timestamp() - ${input.confirmDay}::integer * interval '24 hours'`,
    })
    .where(eq(beliefs.projectId, projectId));

  async function sample(day: number, phase: "before" | "after") {
    const [clock] = await db.execute<{ instant: string }>(sql`
      select to_char((transaction_timestamp() at time zone 'UTC') +
          ${day - input.confirmDay}::integer * interval '24 hours',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as instant`);
    const asOf = clock!.instant;
    const read = (decay: boolean) =>
      retrieve(db, Buffer.alloc(32), projectId, "Redis", {
        fusion,
        topK: types.length,
        flagsSnapshot: flags(decay),
        salienceDecay: { asOf, halfLifeDays: input.halfLifeDays, weight: input.weight },
      });
    const control = await read(false);
    const experiment = await read(true);
    const [trace] = await db
      .select({ candidates: retrievalTraces.candidates })
      .from(retrievalTraces)
      .where(
        and(eq(retrievalTraces.id, experiment.traceId), eq(retrievalTraces.projectId, projectId)),
      );
    const details = Trace.parse(trace?.candidates);
    const stored = await db.select().from(beliefs).where(eq(beliefs.projectId, projectId));
    return types.map((type) => {
      const belief = stored.find((b) => b.subject === type);
      if (!belief || belief.salience === null || belief.confidence === null)
        throw Error("INVALID_BELIEF");
      const index = experiment.candidates.findIndex(
        (c) => c.beliefVersionId === belief.currentVersionId,
      );
      const controlIndex = control.candidates.findIndex(
        (c) => c.beliefVersionId === belief.currentVersionId,
      );
      const item = details[index],
        candidate = experiment.candidates[index],
        baseline = control.candidates[controlIndex];
      if (
        !candidate ||
        !baseline ||
        !item ||
        item.beliefVersionId !== candidate.beliefVersionId ||
        item.fusedScore !== candidate.fusedScore ||
        item.salienceDecay.asOf !== asOf ||
        item.salienceDecay.weight !== input.weight ||
        item.salienceDecay.halfLifeDays !== (type === "fact" ? null : input.halfLifeDays[type]) ||
        item.salienceDecay.baseScore !== baseline.fusedScore
      )
        throw Error("INVALID_TRACE");
      return {
        day,
        phase,
        type,
        ageDays: item.salienceDecay.elapsedDays,
        storedSalience: Number(belief.salience),
        projected: item.salienceDecay.projected,
        confidence: Number(belief.confidence),
        evidenceCount: belief.evidenceCount,
        controlScore: baseline.fusedScore,
        controlRank: controlIndex + 1,
        score: candidate.fusedScore,
        rank: index + 1,
      };
    });
  }

  const rows = [];
  for (const d of input.sampleDays) {
    rows.push(...(await sample(d, d <= input.confirmDay ? "before" : "after")));
    if (d === input.confirmDay) {
      if ((await write("progress")).relation !== "strengthen") throw Error("MISSING_CONFIRMATION");
      rows.push(...(await sample(d, "after")));
    }
  }
  return { model: "exponential-v1", ...input, rows };
}
type Report = Awaited<ReturnType<typeof measure>>;

/** Publish only after the transaction has rolled back, including both sets of traces. */
export async function runSalienceSeries(
  db: PostgresJsDatabase,
  input: SeriesInput,
): Promise<Report> {
  const done = new Error("ROLLBACK_SERIES");
  let report: Report | undefined;
  try {
    await db.transaction(async (tx) => {
      report = await measure(tx, input);
      throw done;
    });
  } catch (error) {
    if (error === done && report) return report;
    throw error;
  }
  throw Error("EXPECTED_ROLLBACK");
}

export function seriesCsv({ rows, weight, halfLifeDays, confirmDay }: Report) {
  const header =
    "day,phase,type,confirm_day,half_life_days,weight,age_days,stored_salience,projected,confidence,evidence_count,control_score,control_rank,score,rank";
  return [
    header,
    ...rows.map((r) =>
      [
        r.day,
        r.phase,
        r.type,
        confirmDay,
        r.type === "fact" ? null : halfLifeDays[r.type],
        weight,
        r.ageDays,
        r.storedSalience,
        r.projected,
        r.confidence,
        r.evidenceCount,
        r.controlScore,
        r.controlRank,
        r.score,
        r.rank,
      ].join(","),
    ),
    "",
  ].join("\r\n");
}
