import type { FeatureFlags } from "@mnemic/shared/flags";
import { and, eq, inArray } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { uuidv7 } from "uuidv7";
import { answerMemories } from "../src/chat/answer-memory.js";
import { buildChatSystemPrompt } from "../src/chat/prompt.js";
import { enterMessage } from "../src/chat/respond.js";
import { createConversation } from "../src/chat/service.js";
import { runExtractionWriteback } from "../src/chat/writeback.js";
import { beliefs, beliefVersions, observations, projects } from "../src/db/schema.js";
import { readFeatureFlags } from "../src/flags/repository.js";
import { captureFeatureFlags } from "../src/flags/runtime.js";
import type { ProviderFactory } from "../src/providers/factory.js";
import { retrieve, type RetrievalCandidate } from "../src/retrieval/search.js";
import { answerWithBudget, type ContextModel } from "./benchmark-answer.js";
import type { ModelCallBudget } from "./benchmark-call-budget.js";
import { buildMemoryBenchmark } from "./memory-benchmark.js";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";

type Dataset = {
  schemaVersion: 1;
  datasetId: string;
  projects: {
    id: string;
    sessions: { id: string; messages: readonly { id: string; text: string }[] }[];
    questions: { id: string; text: string; untilSessionId: string; queryValidAt?: string | null }[];
  }[];
};

export type ReplayDependencies = {
  db: PostgresJsDatabase;
  masterKey: Buffer;
  providerName: string;
  factory: ProviderFactory;
  answerModel: ContextModel;
  callBudget?: ModelCallBudget;
};

async function selectedSources(
  db: PostgresJsDatabase,
  projectId: string,
  candidates: RetrievalCandidate[],
  evidenceByMessage: ReadonlyMap<string, string>,
  scope: string,
) {
  if (!candidates.length) return [];
  const sources = await db
    .select({
      versionId: beliefVersions.id,
      beliefId: beliefs.id,
      messageId: observations.evidenceId,
    })
    .from(beliefVersions)
    .innerJoin(beliefs, eq(beliefs.id, beliefVersions.beliefId))
    .innerJoin(observations, eq(observations.id, beliefVersions.sourceObservationId))
    .where(
      and(
        eq(beliefs.projectId, projectId),
        eq(observations.projectId, projectId),
        inArray(
          beliefVersions.id,
          candidates.map((c) => c.beliefVersionId),
        ),
      ),
    );
  const byVersion = new Map(sources.map((source) => [source.versionId, source]));
  return candidates.map(({ beliefId, beliefVersionId }) => {
    const source = byVersion.get(beliefVersionId);
    const evidenceId = source && evidenceByMessage.get(source.messageId);
    if (!evidenceId || source?.beliefId !== beliefId)
      throw Error("INVALID_" + scope + "_MNEMIC_SOURCES");
    return evidenceId;
  });
}

export async function runMnemicReplay(
  scope: "SURVIVAL" | "BENCHMARK",
  options: {
    inputTokenBudget: number;
    questionIds?: string[] | undefined;
    mnemicFlagOverrides?: { [K in keyof FeatureFlags]?: boolean | undefined } | undefined;
  },
  dependencies: ReplayDependencies,
) {
  const { inputTokenBudget, questionIds, mnemicFlagOverrides } = options;
  const { db, masterKey, providerName, factory, answerModel, callBudget } = dependencies;
  const dataset: Dataset =
    scope === "SURVIVAL" ? buildMemorySurvivalDataset() : buildMemoryBenchmark();
  const title = scope === "SURVIVAL" ? "Survival" : "Synthetic";
  const requested = new Set(questionIds);
  const selected = dataset.projects.map((project) => ({
    project,
    questions: project.questions.filter(({ id }) => !questionIds || requested.has(id)),
  }));
  if (
    questionIds &&
    selected.reduce((sum, { questions }) => sum + questions.length, 0) !== requested.size
  ) {
    throw Error("UNKNOWN_BENCHMARK_QUESTION");
  }

  const overrides = Object.fromEntries(
    Object.entries(mnemicFlagOverrides ?? {}).filter(([, enabled]) => enabled !== undefined),
  );
  // Only an explicit synthetic experiment may mutate salience during retrieval.
  const reinforce = scope === "BENCHMARK" && overrides.read_time_reinforcement === true;
  const stored = await readFeatureFlags(db);
  const mnemicFlagsSnapshot = await captureFeatureFlags(db, {
    flagsSnapshot: {
      ...stored,
      flags: { ...stored.flags, ...overrides, read_time_reinforcement: reinforce },
    },
  });
  const models = {
    providerName,
    factory,
    flagsSnapshot: mnemicFlagsSnapshot,
    ...(callBudget ? { admitModelCall: callBudget.admit } : {}),
  };

  const rows: ({
    projectId: string;
    questionId: string;
    untilSessionId: string;
    traceId: string;
    beliefVersionIds: string[];
    sourceEvidenceIds: string[];
    retrievalAbstained: boolean;
  } & Awaited<ReturnType<typeof answerWithBudget>>)[] = [];

  for (const { project, questions } of selected) {
    if (questions.length === 0) continue;
    const projectId = uuidv7();
    const evidenceByMessage = new Map<string, string>();
    await db.insert(projects).values({ id: projectId, name: `${title} evaluation: ${project.id}` });
    let replayed = 0;

    // The unrecorded probe follows the deletion probe in the dataset, but
    // sees an earlier prefix. Run in cutoff order and restore report order.
    const schedule = questions.map((question, index) => ({
      question,
      index,
      cutoff: project.sessions.findIndex(({ id }) => id === question.untilSessionId),
    }));
    const offset = rows.length;
    for (const { question, index, cutoff } of schedule.sort((a, b) => a.cutoff - b.cutoff)) {
      if (cutoff < 0) throw Error("INVALID_" + scope + "_CUTOFF");
      while (replayed <= cutoff) {
        const session = project.sessions[replayed]!;
        const conversation = await createConversation(db, { projectId, title: session.id });
        if (!conversation) throw Error(scope + "_CONVERSATION_NOT_CREATED");
        for (const { id, text } of session.messages) {
          const entered = await enterMessage(db, conversation.id, text, projectId);
          if (entered.kind !== "ok") throw Error(scope + "_EVIDENCE_NOT_RECORDED");
          evidenceByMessage.set(entered.userMessageId, id);
          const written = await runExtractionWriteback(
            db,
            masterKey,
            { projectId, evidenceId: entered.userMessageId, text },
            models,
          );
          callBudget?.throwIfDenied();
          if (written.degraded) throw Error(scope + "_EXTRACTION_DEGRADED");
        }
        replayed++;
      }

      const result = await retrieve(db, masterKey, projectId, question.text, {
        ...models,
        ...(question.queryValidAt != null ? { validAt: question.queryValidAt } : {}),
      });
      callBudget?.throwIfDenied();
      const { memories, abstained } = answerMemories(result, projectId);
      rows[offset + index] = {
        projectId,
        questionId: question.id,
        untilSessionId: question.untilSessionId,
        traceId: result.traceId,
        beliefVersionIds: result.candidates.map(({ beliefVersionId }) => beliefVersionId),
        sourceEvidenceIds: await selectedSources(
          db,
          projectId,
          result.candidates,
          evidenceByMessage,
          scope,
        ),
        retrievalAbstained: abstained,
        ...(await answerWithBudget(
          answerModel,
          [
            { role: "system", content: buildChatSystemPrompt(memories) },
            { role: "user", content: question.text },
          ],
          inputTokenBudget,
        )),
      };
    }
  }

  return {
    schemaVersion: dataset.schemaVersion,
    datasetId: dataset.datasetId,
    method: "mnemic" as const,
    inputTokenBudget,
    mnemicFlagsSnapshot,
    rows,
  };
}
