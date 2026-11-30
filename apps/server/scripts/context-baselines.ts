import { z } from "zod";
import { buildMemoryBenchmark } from "./memory-benchmark.js";

const prompt = "Answer from the provided project history. If the evidence is insufficient, say so.";

type Message = Readonly<{ role: "system" | "user"; content: string }>;

type ContextModel = {
  countInputTokens(messages: readonly Message[]): number | Promise<number>;
  answer(messages: readonly Message[]): string | Promise<string>;
};

const baselineOptions = z
  .object({
    inputTokenBudget: z.number().int().positive().safe(),
    questionIds: z
      .array(z.string())
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
  })
  .strict();

const contextOptions = baselineOptions.extend({
  windowSessionCount: z.number().int().positive().safe(),
});
const vectorOptions = baselineOptions.extend({ topK: z.number().int().positive().safe() });

type Baseline = "no-memory" | "sliding-window" | "full-context" | "vector-memory";
type Session = ReturnType<typeof buildMemoryBenchmark>["projects"][number]["sessions"][number];
type Context = readonly [Baseline, readonly Session[]];
type VectorModel = ContextModel & {
  embed(text: string): readonly number[] | Promise<readonly number[]>;
};

type ResultRow = {
  questionId: string;
  baseline: Baseline;
  sessionIds: string[];
  inputTokens: number;
} & ({ status: "answered"; answer: string } | { status: "context-overflow" });

async function runBaselines(
  options: z.infer<typeof baselineOptions>,
  model: ContextModel,
  contextsFor: (visible: readonly Session[], question: string) => Context[] | Promise<Context[]>,
) {
  const benchmark = buildMemoryBenchmark();
  const cases = benchmark.projects.flatMap((project) =>
    project.questions.map((question) => ({ project, question })),
  );
  const ids = new Set(options.questionIds);
  const selected = options.questionIds
    ? cases.filter(({ question }) => ids.has(question.id))
    : cases;
  if (options.questionIds && selected.length !== ids.size)
    throw Error("UNKNOWN_BENCHMARK_QUESTION");

  const rows: ResultRow[] = [];
  for (const { project, question } of selected) {
    const cutoff = project.sessions.findIndex((session) => session.id === question.untilSessionId);
    if (cutoff < 0) throw Error("UNKNOWN_BENCHMARK_CUTOFF");
    const visible = project.sessions.slice(0, cutoff + 1);
    for (const [baseline, sessions] of await contextsFor(visible, question.text)) {
      const inputMessages: Message[] = [
        { role: "system", content: prompt },
        ...sessions.flatMap((session) =>
          session.messages.map(({ speaker, text }) => ({ role: speaker, content: text })),
        ),
        { role: "user", content: question.text },
      ];
      const messages = Object.freeze(inputMessages.map((message) => Object.freeze(message)));
      const inputTokens = await model.countInputTokens(messages);
      if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) {
        throw Error("INVALID_CONTEXT_TOKEN_COUNT");
      }

      const row = {
        questionId: question.id,
        baseline,
        sessionIds: sessions.map((session) => session.id),
        inputTokens,
      };
      if (inputTokens > options.inputTokenBudget) {
        rows.push({ ...row, status: "context-overflow" });
      } else {
        const answer = await model.answer(messages);
        rows.push({ ...row, status: "answered", answer });
      }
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
  const options = contextOptions.parse(input);
  const report = await runBaselines(options, model, (visible) => [
    ["no-memory", []],
    ["sliding-window", visible.slice(-options.windowSessionCount)],
    ["full-context", visible],
  ]);
  return { ...report, windowSessionCount: options.windowSessionCount };
}

function unitVector(vector: readonly number[]) {
  let largest = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw Error("INVALID_BENCHMARK_EMBEDDING");
    largest = Math.max(largest, Math.abs(value));
  }
  if (largest === 0) throw Error("INVALID_BENCHMARK_EMBEDDING");

  // Rescaling first avoids overflow and underflow in the squared norm.
  const scaled = vector.map((value) => value / largest);
  const norm = Math.sqrt(scaled.reduce((sum, value) => sum + value * value, 0));
  return scaled.map((value) => value / norm);
}

export async function runVectorMemoryBaseline(input: unknown, model: VectorModel) {
  const options = vectorOptions.parse(input);
  const embeddings = new Map<string, number[]>();
  let dimensions: number | undefined;
  async function embed(text: string) {
    const vector = unitVector(await model.embed(text));
    dimensions ??= vector.length;
    if (vector.length !== dimensions) throw Error("INCOMPATIBLE_BENCHMARK_EMBEDDING");
    return vector;
  }

  const report = await runBaselines(options, model, async (visible, question) => {
    const query = await embed(question);
    const candidates: { index: number; score: number }[] = [];
    for (const [index, session] of visible.entries()) {
      let vector = embeddings.get(session.id);
      if (!vector) {
        vector = await embed(session.messages.map(({ text }) => text).join("\n"));
        embeddings.set(session.id, vector);
      }
      const score = vector.reduce((sum, value, axis) => sum + value * query[axis]!, 0);
      candidates.push({ index, score });
    }

    candidates.sort((a, b) => b.score - a.score || a.index - b.index);
    const selected = candidates
      .slice(0, options.topK)
      .sort((a, b) => a.index - b.index)
      .map(({ index }) => visible[index]!);
    return [["vector-memory", selected]];
  });
  return { ...report, topK: options.topK };
}
