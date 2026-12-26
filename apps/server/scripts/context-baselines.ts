import { z } from "zod";
import {
  answerWithBudget,
  baselineOptions,
  measurePrompt,
  type ContextModel,
  type Message,
} from "./benchmark-answer.js";
import { createBaselineEmbedder, rankByCosine } from "./baseline-embeddings.js";
import { createMem0Replay, type Mem0Model } from "./mem0-write-baseline.js";
import { buildMemoryBenchmark } from "./memory-benchmark.js";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";

const prompt = "Answer from the provided project history. If the evidence is insufficient, say so.";

const contextOptions = baselineOptions.extend({
  windowSessionCount: z.number().int().positive().safe(),
});
const vectorOptions = baselineOptions.extend({ topK: z.number().int().positive().safe() });

type Baseline = "no-memory" | "sliding-window" | "full-context" | "vector-memory";
export type BaselineMethod = Baseline | "mem0-style";
export type BaselineModel = ContextModel & Mem0Model;
type Session = {
  id: string;
  messages: readonly { speaker: "user"; text: string }[];
};
type Benchmark<SourceSession extends Session = Session> = {
  datasetId: string;
  projects: readonly {
    id: string;
    sessions: readonly SourceSession[];
    questions: readonly { id: string; text: string; untilSessionId: string }[];
  }[];
};
type ContextRefs = { sessionIds: string[] } & (
  { baseline: Baseline } | { baseline: "mem0-style"; untilSessionId: string; memoryIds: string[] }
);
type Context = ContextRefs & { history: Message[] };
type VectorModel = ContextModel & {
  embed(text: string): readonly number[] | Promise<readonly number[]>;
};

type ResultRow = ContextRefs & { questionId: string; inputTokens: number } & (
    { status: "answered"; answer: string } | { status: "context-overflow" }
  );

function sessionContext(baseline: Baseline, sessions: readonly Session[]): Context {
  return {
    baseline,
    sessionIds: sessions.map((session) => session.id),
    history: sessions.flatMap((session) =>
      session.messages.map(({ speaker, text }) => ({ role: speaker, content: text })),
    ),
  };
}

function* selectedQuestions<SourceSession extends Session>(
  benchmark: Benchmark<SourceSession>,
  options: z.infer<typeof baselineOptions>,
) {
  const cases = benchmark.projects.flatMap((project) =>
    project.questions.map((question) => ({ project, question })),
  );
  const ids = new Set(options.questionIds);
  const selected = options.questionIds
    ? cases.filter(({ question }) => ids.has(question.id))
    : cases;
  if (options.questionIds && selected.length !== ids.size)
    throw Error("UNKNOWN_BENCHMARK_QUESTION");

  for (const { project, question } of selected) {
    const cutoff = project.sessions.findIndex((session) => session.id === question.untilSessionId);
    if (cutoff < 0) throw Error("UNKNOWN_BENCHMARK_CUTOFF");
    const visible = project.sessions.slice(0, cutoff + 1);
    yield { project, question, visible };
  }
}

function baselinePrompt(history: Message[], question: string): Message[] {
  return [{ role: "system", content: prompt }, ...history, { role: "user", content: question }];
}

export async function measureFullContext(
  options: z.infer<typeof baselineOptions>,
  counter: Pick<ContextModel, "countInputTokens">,
) {
  const prompts = [];
  for (const { question, visible } of selectedQuestions(buildMemoryBenchmark(), options)) {
    const { history } = sessionContext("full-context", visible);
    const { inputTokens, overflow } = await measurePrompt(
      counter,
      baselinePrompt(history, question.text),
      options.inputTokenBudget,
    );
    prompts.push({ questionId: question.id, inputTokens, overflow });
  }
  return prompts;
}

async function runBaselines<SourceSession extends Session>(
  benchmark: Benchmark<SourceSession>,
  options: z.infer<typeof baselineOptions>,
  modelFor: (method: BaselineMethod) => ContextModel,
  contextsFor: (
    visible: readonly SourceSession[],
    question: string,
    projectId: string,
  ) => Context[] | Promise<Context[]>,
) {
  const rows: ResultRow[] = [];
  for (const { project, question, visible } of selectedQuestions(benchmark, options)) {
    for (const { history, ...refs } of await contextsFor(visible, question.text, project.id)) {
      rows.push({
        questionId: question.id,
        ...refs,
        ...(await answerWithBudget(
          modelFor(refs.baseline),
          baselinePrompt(history, question.text),
          options.inputTokenBudget,
        )),
      });
    }
  }

  return {
    schemaVersion: 1,
    datasetId: benchmark.datasetId,
    inputTokenBudget: options.inputTokenBudget,
    rows,
  };
}

export async function runContextBaselines(input: unknown, model: ContextModel) {
  return contextRun(contextOptions.parse(input), () => model);
}

async function contextRun(
  options: z.infer<typeof contextOptions>,
  modelFor: (method: BaselineMethod) => ContextModel,
) {
  const report = await runBaselines(buildMemoryBenchmark(), options, modelFor, (visible) => [
    sessionContext("no-memory", []),
    sessionContext("sliding-window", visible.slice(-options.windowSessionCount)),
    sessionContext("full-context", visible),
  ]);
  return { ...report, windowSessionCount: options.windowSessionCount };
}

async function runVectorBaseline(benchmark: Benchmark, input: unknown, model: VectorModel) {
  const options = vectorOptions.parse(input);
  const embeddings = new Map<string, number[]>();
  const embed = createBaselineEmbedder((text) => model.embed(text));

  const report = await runBaselines(
    benchmark,
    options,
    () => model,
    async (visible, question) => {
      const query = await embed(question);
      const candidates: { index: number; vector: number[] }[] = [];
      for (const [index, session] of visible.entries()) {
        let vector = embeddings.get(session.id);
        if (!vector) {
          vector = await embed(session.messages.map(({ text }) => text).join("\n"));
          embeddings.set(session.id, vector);
        }
        candidates.push({ index, vector });
      }

      const selected = rankByCosine(query, candidates)
        .slice(0, options.topK)
        .sort((a, b) => a.index - b.index)
        .map(({ index }) => visible[index]!);
      return [sessionContext("vector-memory", selected)];
    },
  );
  return { ...report, topK: options.topK };
}

export function runVectorMemoryBaseline(input: unknown, model: VectorModel) {
  return runVectorBaseline(buildMemoryBenchmark(), input, model);
}

export function runSurvivalVectorBaseline(input: unknown, model: VectorModel) {
  return runVectorBaseline(buildMemorySurvivalDataset(), input, model);
}

const mem0Options = vectorOptions.extend({ candidateLimit: z.number().int().positive().safe() });

export async function runMem0Baseline(input: unknown, model: ContextModel & Mem0Model) {
  const options = mem0Options.parse(input);
  const replay = createMem0Replay(model, options.candidateLimit);
  const projects = new Map<string, ReturnType<typeof replay.createProject>>();
  const report = await runBaselines(
    buildMemoryBenchmark(),
    options,
    () => model,
    async (visible, question, projectId) => {
      let writer = projects.get(projectId);
      if (!writer) {
        writer = replay.createProject();
        projects.set(projectId, writer);
      }
      const snapshot = await writer.through(visible);
      if (!snapshot) throw Error("UNKNOWN_BENCHMARK_CUTOFF");

      const selected = snapshot.entries.length
        ? rankByCosine(await replay.embed(question), snapshot.entries).slice(0, options.topK)
        : [];
      return [
        {
          baseline: "mem0-style",
          untilSessionId: snapshot.sessionId,
          memoryIds: selected.map(({ memory }) => memory.id),
          sessionIds: [...new Set(selected.map(({ memory }) => memory.sourceSessionId))],
          history: selected.map(({ memory }) => ({ role: "user", content: memory.text })),
        },
      ];
    },
  );
  const writeReplay = [...projects].map(([projectId, writer]) => ({
    projectId,
    sessions: writer.records(),
  }));
  return { ...report, candidateLimit: options.candidateLimit, topK: options.topK, writeReplay };
}

const modelLabel = z.string().trim().min(1);
export const memoryBaselineSuiteOptions = mem0Options.extend({
  windowSessionCount: contextOptions.shape.windowSessionCount,
  generationModel: modelLabel,
  embeddingModel: modelLabel,
  mem0ExtractionModel: modelLabel,
  mem0ClassificationModel: modelLabel,
  seed: z.number().int().safe(),
});

export async function runMemoryBaselineSuite(input: unknown, model: BaselineModel) {
  return runMemoryBaselineSuiteByMethod(input, () => model);
}

export async function runMemoryBaselineSuiteByMethod(
  input: unknown,
  modelFor: (method: BaselineMethod) => BaselineModel,
) {
  const { inputTokenBudget, questionIds, windowSessionCount, topK, candidateLimit, ...metadata } =
    memoryBaselineSuiteOptions.parse(input);
  const shared = { inputTokenBudget, questionIds };
  const context = await contextRun({ ...shared, windowSessionCount }, modelFor);
  const vector = await runVectorMemoryBaseline({ ...shared, topK }, modelFor("vector-memory"));
  const mem0 = await runMem0Baseline({ ...shared, topK, candidateLimit }, modelFor("mem0-style"));

  return {
    schemaVersion: context.schemaVersion,
    datasetId: context.datasetId,
    ...metadata,
    inputTokenBudget,
    windowSessionCount,
    topK,
    candidateLimit,
    questionIds: vector.rows.map(({ questionId }) => questionId),
    fullContextOverflowQuestionIds: context.rows
      .filter(
        ({ baseline, status }) => baseline === "full-context" && status === "context-overflow",
      )
      .map(({ questionId }) => questionId),
    rows: [...context.rows, ...vector.rows, ...mem0.rows],
    writeReplay: mem0.writeReplay,
  };
}
