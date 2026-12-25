import { z } from "zod";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";
import { checkBenchmarkReranker, checkResolutionFlags } from "./benchmark-options.js";
import { benchmarkDecayExperiment, survivalPairOptions } from "./survival-pair-options.js";

const unitCost = z.number().int().nonnegative().safe();
const inputSchema = z
  .object({
    options: survivalPairOptions,
    unitCostMicroUsd: z
      .object({
        extraction: unitCost,
        embedding: unitCost,
        answer: unitCost,
        reranker: unitCost.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

function formatUsd(microUsd: bigint) {
  const scale = 1_000_000n;
  return `${microUsd / scale}.${String(microUsd % scale).padStart(6, "0")}`;
}

export function planSurvivalRun(input: unknown) {
  const { options, unitCostMicroUsd } = inputSchema.parse(input);
  const rerank = options.mnemicFlagOverrides?.reranker;
  checkBenchmarkReranker(rerank, options.resolutionExperiment, options.maxModelCalls !== undefined);
  checkResolutionFlags(
    options.resolutionExperiment,
    options.mnemicFlagOverrides?.read_time_reinforcement === true,
  );
  const decay = benchmarkDecayExperiment(
    "SURVIVAL",
    options.resolutionExperiment,
    options.mnemicFlagOverrides?.decay,
  );
  const dataset = buildMemorySurvivalDataset();
  const requested = new Set(options.questionIds);
  const selected = dataset.projects.flatMap((project) => {
    const questions = project.questions.filter(
      ({ id }) => !options.questionIds || requested.has(id),
    );
    return questions.length ? [{ project, questions }] : [];
  });
  const questions = selected.flatMap((entry) => entry.questions);
  if (options.questionIds && questions.length !== requested.size) {
    throw Error("UNKNOWN_BENCHMARK_QUESTION");
  }

  const projects = selected.map(({ project, questions }) => {
    const stopAfterSessionId = questions.at(-1)!.untilSessionId;
    const cutoff = project.sessions.findIndex(({ id }) => id === stopAfterSessionId);
    if (cutoff < 0) throw Error("INVALID_SURVIVAL_CUTOFF");
    const prefix = project.sessions.slice(0, cutoff + 1);
    return {
      projectId: project.id,
      stopAfterSessionId,
      sessionCount: prefix.length,
      messageCount: prefix.reduce((sum, session) => sum + session.messages.length, 0),
      questionIds: questions.map(({ id }) => id),
    };
  });

  const sessions = projects.reduce((sum, project) => sum + project.sessionCount, 0);
  const messages = projects.reduce((sum, project) => sum + project.messageCount, 0);
  const questionCount = questions.length;
  let nominalEstimateUsd = null;
  if (unitCostMicroUsd) {
    const extraction = BigInt(unitCostMicroUsd.extraction);
    const embedding = BigInt(unitCostMicroUsd.embedding);
    const answer = BigInt(unitCostMicroUsd.answer);
    const scorePrice = rerank ? unitCostMicroUsd.reranker : 0;
    if (scorePrice === undefined) throw Error("MISSING_SURVIVAL_RERANK_PRICE");
    const questionCost = BigInt(questionCount) * (embedding + answer);
    const mnemicQueryCost =
      options.mnemicFlagOverrides?.retrieval_vector === false ? 0n : embedding;
    const mnemic =
      BigInt(messages) * extraction +
      BigInt(questionCount) * (mnemicQueryCost + answer + BigInt(scorePrice));
    const vectorMemory = BigInt(sessions) * embedding + questionCost;
    nominalEstimateUsd = {
      mnemic: formatUsd(mnemic),
      vectorMemory: formatUsd(vectorMemory),
      total: formatUsd(mnemic + vectorMemory),
    };
  }

  return {
    schemaVersion: dataset.schemaVersion,
    datasetId: dataset.datasetId,
    ...(decay ? { decayProfile: decay.id } : {}),
    options,
    projectCount: projects.length,
    questionCount,
    checkpoints: dataset.checkpoints.map((checkpoint) => ({
      checkpoint,
      questionCount: questions.filter((question) => question.checkpoint === checkpoint).length,
    })),
    projects,
    calls: {
      mnemic: {
        extractionFirstAttempts: messages,
        queryEmbeddingsIfEnabled: questionCount,
        indexEmbeddings: null,
        ...(rerank ? { maxRerankCalls: questionCount } : {}),
        maxAnswers: questionCount,
      },
      vectorMemory: {
        sessionEmbeddings: sessions,
        queryEmbeddings: questionCount,
        maxAnswers: questionCount,
      },
    },
    unitCostMicroUsd: unitCostMicroUsd ?? null,
    nominalEstimateUsd,
  };
}
