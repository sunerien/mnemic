import { z } from "zod";
import { memoryBaselineSuiteOptions } from "./context-baselines.js";
import { buildMemoryBenchmark } from "./memory-benchmark.js";

const methods = [
  "no-memory",
  "sliding-window",
  "full-context",
  "vector-memory",
  "mem0-style",
] as const;
const method = z.enum(methods);
const ids = z.array(z.string().min(1)).refine((list) => new Set(list).size === list.length);
const rowFields = z
  .object({
    baseline: method,
    questionId: z.string(),
    sessionIds: ids,
    inputTokens: z.number().int().positive().safe(),
    untilSessionId: z.string().optional(),
    memoryIds: ids.optional(),
  })
  .strict();
const row = z.discriminatedUnion("status", [
  rowFields.extend({ status: z.literal("answered"), answer: z.string() }),
  rowFields.extend({ status: z.literal("context-overflow") }),
]);

const snapshot = z
  .object({
    sessionId: z.string(),
    decisions: z.array(
      z
        .object({
          fact: z.string().min(1),
          operation: z.enum(["ADD", "UPDATE", "DELETE", "NOOP"]),
          memoryId: z.string().min(1).nullable(),
        })
        .strict()
        .refine(({ operation, memoryId }) => (operation === "NOOP") === (memoryId === null)),
    ),
    memories: z.array(
      z
        .object({
          id: z.string().min(1),
          text: z.string().min(1),
          sourceSessionId: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

const suiteSchema = memoryBaselineSuiteOptions.extend({
  schemaVersion: z.literal(1),
  datasetId: z.string(),
  questionIds: ids.refine((list) => list.length > 0),
  fullContextOverflowQuestionIds: ids,
  rows: z.array(row).max(500),
  writeReplay: z.array(
    z
      .object({
        projectId: z.string(),
        sessions: z.array(snapshot),
      })
      .strict(),
  ),
});

type Project = ReturnType<typeof buildMemoryBenchmark>["projects"][number];
type Session = Project["sessions"][number];
type Row = z.infer<typeof row>;
type Snapshot = z.infer<typeof snapshot>;
type Memory = Snapshot["memories"][number];

// The writer allocates IDs across the suite but keeps a separate index per project.
function validateSnapshot(entry: Snapshot, active: Map<string, Memory>, allocated: Set<string>) {
  for (const { operation, memoryId, fact } of entry.decisions) {
    if (memoryId === null) continue; // Only NOOP passes the schema with a null ID.
    if (operation === "ADD") {
      if (allocated.has(memoryId)) throw Error("INVALID_BASELINE_SNAPSHOT");
      allocated.add(memoryId);
    } else if (!active.has(memoryId)) {
      throw Error("INVALID_BASELINE_SNAPSHOT");
    }
    if (operation === "DELETE") {
      active.delete(memoryId);
    } else {
      active.set(memoryId, { id: memoryId, text: fact, sourceSessionId: entry.sessionId });
    }
  }

  if (entry.memories.length !== active.size) throw Error("INVALID_BASELINE_SNAPSHOT");
  const seen = new Set<string>();
  for (const { id, text, sourceSessionId } of entry.memories) {
    const expected = active.get(id);
    if (seen.has(id) || expected?.text !== text || expected.sourceSessionId !== sourceSessionId) {
      throw Error("INVALID_BASELINE_SNAPSHOT");
    }
    seen.add(id);
  }
}

function sameIds(actual: readonly string[], expected: readonly string[]) {
  return actual.length === expected.length && actual.every((id, index) => id === expected[index]);
}

function resolveHistory(result: Row, visible: Session[], topK: number, windowSize: number) {
  const selected = new Set(result.sessionIds);
  const sourceSessions = visible.filter(({ id }) => selected.has(id));
  const expected = {
    "no-memory": [],
    "full-context": visible,
    "sliding-window": visible.slice(-windowSize),
    "vector-memory": sourceSessions,
  };
  if (
    result.baseline === "mem0-style" ||
    result.memoryIds !== undefined ||
    result.untilSessionId !== undefined ||
    !sameIds(
      result.sessionIds,
      expected[result.baseline].map(({ id }) => id),
    ) ||
    (result.baseline === "vector-memory" &&
      sourceSessions.length !== Math.min(topK, visible.length))
  ) {
    throw Error("INVALID_BASELINE_CONTEXT");
  }
  return sourceSessions;
}

function resolveMemories(result: Row, atCutoff: Snapshot | undefined, limit: number) {
  if (
    !atCutoff ||
    atCutoff.sessionId !== result.untilSessionId ||
    !result.memoryIds ||
    result.memoryIds.length !== Math.min(limit, atCutoff.memories.length)
  ) {
    throw Error("INVALID_BASELINE_MEMORY_SELECTION");
  }
  const byId = new Map(atCutoff.memories.map((memory) => [memory.id, memory]));
  const memories = result.memoryIds.map((id) => {
    const memory = byId.get(id);
    if (!memory) throw Error("INVALID_BASELINE_MEMORY_SELECTION");
    return memory;
  });
  if (!sameIds(result.sessionIds, [...new Set(memories.map((memory) => memory.sourceSessionId))])) {
    throw Error("INVALID_BASELINE_MEMORY_SOURCE");
  }
  return memories;
}

export function prepareMemoryBaselineReview(input: unknown) {
  return inspectMemoryBaselineReview(input).review;
}

export function inspectMemoryBaselineReview(input: unknown) {
  const { rows, writeReplay, ...settings } = suiteSchema.parse(input);
  const benchmark = buildMemoryBenchmark();
  const cases = new Map(
    benchmark.projects.flatMap((project) =>
      project.questions.map((question) => [question.id, { project, question }] as const),
    ),
  );
  if (
    settings.datasetId !== benchmark.datasetId ||
    rows.length !== settings.questionIds.length * methods.length
  ) {
    throw Error("INVALID_BASELINE_RESULT_SET");
  }

  const selected = new Map(
    settings.questionIds.map((id) => {
      const entry = cases.get(id);
      if (!entry) throw Error("UNKNOWN_BASELINE_QUESTION");
      const { project, question } = entry;
      const cutoff = project.sessions.findIndex(
        (session) => session.id === question.untilSessionId,
      );
      return [id, { ...entry, visible: project.sessions.slice(0, cutoff + 1) }] as const;
    }),
  );
  const expectedReplay = new Map<string, Session[]>();
  for (const { project, visible } of selected.values()) {
    if (visible.length > (expectedReplay.get(project.id)?.length ?? 0)) {
      expectedReplay.set(project.id, visible);
    }
  }

  const snapshots = new Map<string, Snapshot>();
  let decisionCount = 0;
  let messageCount = 0;
  const allocated = new Set<string>();
  const replayed = new Set<string>();
  const mem0Writes = writeReplay.flatMap(({ projectId, sessions }) => {
    const expected = expectedReplay.get(projectId);
    if (
      !expected ||
      replayed.has(projectId) ||
      !sameIds(
        sessions.map(({ sessionId }) => sessionId),
        expected.map(({ id }) => id),
      )
    ) {
      throw Error("INVALID_BASELINE_REPLAY");
    }
    replayed.add(projectId);
    const active = new Map<string, Memory>();
    return sessions.flatMap((entry, index) => {
      const sourceSession = expected[index]!;
      validateSnapshot(entry, active, allocated);
      messageCount += sourceSession.messages.length;
      decisionCount += entry.decisions.length;
      snapshots.set(entry.sessionId, entry);
      return entry.decisions.flatMap((decision, ordinal) =>
        decision.operation === "NOOP"
          ? []
          : [
              {
                ...decision,
                id: sourceSession.id + "-write-" + (ordinal + 1),
                sourceSession,
                label: null,
              },
            ],
      );
    });
  });

  const seen = new Set<string>();
  const overflow = new Set<string>();
  const reviewRows = rows.map((result) => {
    const entry = selected.get(result.questionId);
    const key = result.questionId + ":" + result.baseline;
    const fits = result.inputTokens <= settings.inputTokenBudget;
    if (!entry || seen.has(key) || fits !== (result.status === "answered")) {
      throw Error("INVALID_BASELINE_RESULT");
    }
    seen.add(key);
    if (!fits && result.baseline === "full-context") overflow.add(result.questionId);
    const { project, question, visible } = entry;
    const memories =
      result.baseline === "mem0-style"
        ? resolveMemories(result, snapshots.get(question.untilSessionId), settings.topK)
        : null;
    const sourceSessions = memories
      ? visible.filter(({ id }) => result.sessionIds.includes(id))
      : resolveHistory(result, visible, settings.topK, settings.windowSessionCount);
    const goldFact = project.facts.find(
      ({ id }) => question.gold.expected === "answer" && question.gold.factId === id,
    );
    return {
      ...result,
      question,
      referenceAnswer: goldFact?.value ?? null,
      sourceSessions,
      ...(memories ? { memories } : {}),
      annotation:
        result.status === "answered"
          ? {
              id: question.id,
              kind: question.kind,
              expected: question.gold.expected,
              staleFactIds: question.gold.staleFactIds,
              observed: null,
              recalledFactIds: null,
            }
          : null,
    };
  });
  if (
    overflow.size !== settings.fullContextOverflowQuestionIds.length ||
    settings.fullContextOverflowQuestionIds.some((id) => !overflow.has(id))
  ) {
    throw Error("INVALID_BASELINE_OVERFLOW_SET");
  }
  // Both baselines cache sessions across probes. Mem0 embeds and classifies
  // every fact (including NOOP), but queries only nonempty snapshots.
  const vectorCalls = snapshots.size + settings.questionIds.length;
  const mem0Queries = reviewRows.filter((row) => row.memories?.length).length;
  const mem0Calls = snapshots.size + 2 * decisionCount + mem0Queries;
  const answers = reviewRows.filter((row) => row.status === "answered").length;
  return {
    review: { ...settings, rows: reviewRows, mem0Writes },
    calls: { baseline: vectorCalls + mem0Calls + answers, messageCount },
  };
}
