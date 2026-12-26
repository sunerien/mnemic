import { z } from "zod";
import { checkBenchmarkReranker, checkResolutionFlags, suiteOptions } from "./benchmark-options.js";
import { measureBenchmarkContexts } from "./context-baselines.js";
import { buildMemoryBenchmark } from "./memory-benchmark.js";
import { benchmarkDecayExperiment } from "./survival-pair-options.js";

const inputSchema = z.object({ options: suiteOptions }).strict();

export function planMemoryBenchmark(input: unknown) {
  const { options } = inputSchema.parse(input);
  const flags = options.mnemicFlagOverrides;
  checkBenchmarkReranker(
    flags?.reranker,
    options.resolutionExperiment,
    options.maxModelCalls !== undefined,
  );
  checkResolutionFlags(options.resolutionExperiment, flags?.read_time_reinforcement === true);
  const decay = benchmarkDecayExperiment("BENCHMARK", options.resolutionExperiment, flags?.decay);
  const dataset = buildMemoryBenchmark();
  const requested = options.questionIds && new Set(options.questionIds);
  const projects = dataset.projects.flatMap((project) => {
    const questions = project.questions.filter(({ id }) => !requested || requested.has(id));
    if (!questions.length) return [];

    // The unrecorded probe follows deletion in report order but uses an earlier prefix.
    const cutoffs = questions.map(({ untilSessionId }) =>
      project.sessions.findIndex(({ id }) => id === untilSessionId),
    );
    if (cutoffs.includes(-1)) throw Error("INVALID_BENCHMARK_CUTOFF");
    const prefix = project.sessions.slice(0, Math.max(...cutoffs) + 1);
    return [
      {
        projectId: project.id,
        questionIds: questions.map(({ id }) => id),
        stopAfterSessionId: prefix.at(-1)!.id,
        sessionCount: prefix.length,
        messageCount: prefix.reduce((sum, session) => sum + session.messages.length, 0),
      },
    ];
  });
  const questionCount = projects.reduce((sum, project) => sum + project.questionIds.length, 0);
  if (requested && requested.size !== questionCount) throw Error("UNKNOWN_BENCHMARK_QUESTION");
  const sessionCount = projects.reduce((sum, project) => sum + project.sessionCount, 0);
  const messageCount = projects.reduce((sum, project) => sum + project.messageCount, 0);
  const calls = {
    mnemic: {
      extractionFirstAttempts: messageCount,
      queryEmbeddingsIfEnabled: flags?.retrieval_vector === false ? 0 : questionCount,
      indexEmbeddings: null,
      ...(flags?.reranker ? { maxRerankCalls: questionCount } : {}),
      maxAnswers: questionCount,
    },
    "no-memory": { maxAnswers: questionCount },
    "sliding-window": { maxAnswers: questionCount },
    "full-context": { maxAnswers: questionCount },
    "vector-memory": {
      sessionEmbeddings: sessionCount,
      queryEmbeddings: questionCount,
      maxAnswers: questionCount,
    },
    "mem0-style": {
      extractions: sessionCount,
      perFact: { embeddings: 1, classifications: 1 },
      maxQueryEmbeddings: questionCount,
      maxAnswers: questionCount,
    },
  };

  const limit = options.maxModelCalls ?? null;
  function scenario(count: number) {
    return { calls: count, shortfall: limit === null ? null : Math.max(0, count - limit) };
  }

  // These calls still happen when all prompts overflow and both extractors return no facts.
  const vector = calls["vector-memory"];
  const mem0 = calls["mem0-style"];
  const minimum =
    calls.mnemic.extractionFirstAttempts +
    vector.sessionEmbeddings +
    vector.queryEmbeddings +
    mem0.extractions;
  const answers = Object.values(calls).reduce((sum, method) => sum + method.maxAnswers, 0);
  const allFitNoFacts = minimum + answers + calls.mnemic.queryEmbeddingsIfEnabled;
  // One ADD per session makes a memory available at every selected Mem0 cutoff.
  const factCalls = sessionCount * (mem0.perFact.embeddings + mem0.perFact.classifications);
  return {
    schemaVersion: dataset.schemaVersion,
    datasetId: dataset.datasetId,
    ...(decay ? { decayProfile: decay.id } : {}),
    options,
    projectCount: projects.length,
    questionCount,
    sessionCount,
    messageCount,
    projects,
    calls,
    budget: {
      limit,
      minimum: scenario(minimum),
      allFitNoFacts: scenario(allFitNoFacts),
      allFitOneAddPerSession: scenario(allFitNoFacts + factCalls + mem0.maxQueryEmbeddings),
    },
  };
}

export async function splitMemoryBenchmark(plan: ReturnType<typeof planMemoryBenchmark>) {
  const { loadEvaluationCounter } = await import("./evaluation-counter.js");
  const counter = loadEvaluationCounter(plan.options.generationModel);
  const { prompts: rows, comparisonRisks } = await measureBenchmarkContexts(plan.options, counter);

  // Each independent run replays its own project prefixes. Never allocate the cap twice.
  function cohort(overflow: boolean) {
    const questionIds = rows
      .filter((row) => row.overflow === overflow)
      .map((row) => row.questionId);
    if (!questionIds.length) return null;
    const { budget } = planMemoryBenchmark({ options: { ...plan.options, questionIds } });
    return { questionIds, minimumCalls: budget.minimum.calls };
  }

  const fit = cohort(false);
  const overflow = cohort(true);
  const calls = (fit?.minimumCalls ?? 0) + (overflow?.minimumCalls ?? 0);
  const { limit, minimum } = plan.budget;
  return {
    ...plan,
    fullContext: {
      tokenCounter: counter.tokenCounter,
      prompts: rows.map(({ questionId, inputTokens }) => ({ questionId, inputTokens })),
      comparisonRisks,
      fit,
      overflow,
      splitMinimum: {
        calls,
        additionalCalls: calls - minimum.calls,
        shortfall: limit === null ? null : Math.max(0, calls - limit),
      },
    },
  };
}
