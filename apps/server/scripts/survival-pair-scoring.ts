import { z } from "zod";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";
import { scoreMemorySurvival } from "./memory-survival-scoring.js";

const methods = ["mnemic", "vector-memory"] as const;
const grade = z.enum(["correct", "incorrect", "abstain"]);
const positiveInteger = z.number().int().positive().safe();
const label = z.string().trim().min(1);

// Project only the fields used for scoring and evidence review.
const result = z.object({
  questionId: z.string(),
  status: z.enum(["answered", "context-overflow"]),
  inputTokens: positiveInteger,
  answer: z.string().optional(),
});

const inputSchema = z
  .object({
    pair: z
      .object({
        schemaVersion: z.literal(1),
        datasetId: label,
        generationModel: label,
        embeddingModel: label,
        extractionModel: label,
        seed: z.number().int().safe(),
        topK: positiveInteger,
        inputTokenBudget: positiveInteger,
        rows: z
          .array(
            z.object({
              questionId: z.string(),
              mnemic: result.extend({
                untilSessionId: z.string(),
                traceId: z.string().uuid().optional(),
                beliefVersionIds: z.array(z.string().uuid()).optional(),
                retrievalAbstained: z.boolean().optional(),
              }),
              vectorMemory: result.extend({
                baseline: z.literal("vector-memory"),
                sessionIds: z.array(z.string()).max(500).optional(),
              }),
            }),
          )
          .max(180),
      })
      .strict(),
    grades: z
      .array(
        z
          .object({
            questionId: z.string(),
            method: z.enum(methods),
            outcome: grade,
          })
          .strict(),
      )
      .max(360),
  })
  .strict();

const resultKey = { mnemic: "mnemic", "vector-memory": "vectorMemory" } as const;
type Outcome = z.infer<typeof grade> | "context-overflow";
type SessionIndex = ReadonlyMap<string, { index: number; evidenceIds: string[] }>;

function selectedEvidence(
  sessionIds: string[],
  sessions: SessionIndex,
  cutoff: number,
  topK: number,
) {
  if (sessionIds.length > topK) throw Error("INVALID_SURVIVAL_VECTOR_SOURCES");
  let previous = -1;
  const evidenceIds = new Set<string>();
  for (const id of sessionIds) {
    const session = sessions.get(id);
    if (!session || session.index > cutoff || session.index <= previous) {
      throw Error("INVALID_SURVIVAL_VECTOR_SOURCES");
    }
    previous = session.index;
    for (const evidenceId of session.evidenceIds) evidenceIds.add(evidenceId);
  }
  return evidenceIds;
}

export function scoreSurvivalPair(input: unknown) {
  const { pair, grades } = inputSchema.parse(input);
  const dataset = buildMemorySurvivalDataset();
  if (pair.datasetId !== dataset.datasetId) throw Error("UNKNOWN_SURVIVAL_DATASET");

  const questions = new Map(
    dataset.projects.flatMap((project) => {
      const sessions = new Map(
        project.sessions.map(({ id, messages }, index) => [
          id,
          { index, evidenceIds: messages.map((message) => message.id) },
        ]),
      );
      return project.questions.map((question) => [question.id, { question, sessions }] as const);
    }),
  );
  const rows = new Map<string, (typeof pair.rows)[number]>();
  for (const row of pair.rows) {
    const probe = questions.get(row.questionId);
    if (probe?.question.untilSessionId !== row.mnemic.untilSessionId || rows.has(row.questionId)) {
      throw Error("INVALID_SURVIVAL_PAIR_QUESTION");
    }
    for (const { questionId, status, inputTokens, answer } of [row.mnemic, row.vectorMemory]) {
      const answered = status === "answered";
      if (
        row.questionId !== questionId ||
        answered !== inputTokens <= pair.inputTokenBudget ||
        answered !== (answer !== undefined)
      ) {
        throw Error("INVALID_SURVIVAL_PAIR_RESULT");
      }
    }
    rows.set(row.questionId, row);
  }

  function collectOutcomes(method: (typeof methods)[number]) {
    const outcomes = new Map<string, Outcome>();
    const key = resultKey[method];
    for (const row of rows.values()) {
      if (row[key].status === "context-overflow") outcomes.set(row.questionId, "context-overflow");
    }
    for (const entry of grades) {
      if (entry.method !== method) continue;
      if (!rows.has(entry.questionId) || outcomes.has(entry.questionId)) {
        throw Error("INVALID_SURVIVAL_GRADE");
      }
      outcomes.set(entry.questionId, entry.outcome);
    }
    return outcomes;
  }
  const mnemic = collectOutcomes("mnemic");
  const vectorMemory = collectOutcomes("vector-memory");
  const outcomes = { mnemic, "vector-memory": vectorMemory };
  const runs = methods.map((method) => ({
    method,
    outcomes: Array.from(outcomes[method], ([questionId, outcome]) => ({ questionId, outcome })),
  }));

  const questionReviews = Array.from(questions.values()).flatMap(({ question, sessions }) => {
    const row = rows.get(question.id);
    if (!row) return [];
    const sessionIds = row.vectorMemory.sessionIds;
    const selected = sessionIds
      ? selectedEvidence(
          sessionIds,
          sessions,
          sessions.get(question.untilSessionId)!.index,
          pair.topK,
        )
      : null;
    const mnemicOutcome = mnemic.get(question.id) ?? "ungraded";
    const vectorOutcome = vectorMemory.get(question.id) ?? "ungraded";
    if (mnemicOutcome === "correct" && vectorOutcome === "correct") return [];
    const goldEvidenceIds = question.gold.evidenceIds;
    return [
      {
        questionId: question.id,
        checkpoint: question.checkpoint,
        kind: question.kind,
        goldEvidenceIds,
        mnemic: {
          outcome: mnemicOutcome,
          inputTokens: row.mnemic.inputTokens,
          traceId: row.mnemic.traceId ?? null,
          beliefVersionIds: row.mnemic.beliefVersionIds ?? null,
          retrievalAbstained: row.mnemic.retrievalAbstained ?? null,
        },
        vectorMemory: {
          outcome: vectorOutcome,
          inputTokens: row.vectorMemory.inputTokens,
          sessionIds: sessionIds ?? null,
          selectedGoldEvidenceIds: selected
            ? goldEvidenceIds.filter((id) => selected.has(id))
            : null,
          missingGoldEvidenceIds: selected
            ? goldEvidenceIds.filter((id) => !selected.has(id))
            : null,
        },
      },
    ];
  });

  return {
    ...scoreMemorySurvival({
      schemaVersion: pair.schemaVersion,
      datasetId: pair.datasetId,
      generationModel: pair.generationModel,
      seed: pair.seed,
      runs,
    }),
    embeddingModel: pair.embeddingModel,
    extractionModel: pair.extractionModel,
    inputTokenBudget: pair.inputTokenBudget,
    topK: pair.topK,
    questionReviews,
  };
}
