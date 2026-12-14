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
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";
import type { SurvivalCallBudget } from "./survival-call-budget.js";
import { survivalMnemicOptions } from "./survival-pair-options.js";

async function selectedSources(
  db: PostgresJsDatabase,
  projectId: string,
  candidates: RetrievalCandidate[],
  evidenceByMessage: ReadonlyMap<string, string>,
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
      throw Error("INVALID_SURVIVAL_MNEMIC_SOURCES");
    return evidenceId;
  });
}

export async function runSurvivalMnemic(
  input: unknown,
  dependencies: {
    db: PostgresJsDatabase;
    masterKey: Buffer;
    providerName: string;
    factory: ProviderFactory;
    answerModel: ContextModel;
    callBudget?: SurvivalCallBudget;
  },
) {
  const { inputTokenBudget, questionIds, mnemicFlagOverrides } = survivalMnemicOptions.parse(input);
  const { db, masterKey, providerName, factory, answerModel, callBudget } = dependencies;
  const dataset = buildMemorySurvivalDataset();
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

  const stored = await readFeatureFlags(db);
  const overrides = Object.fromEntries(
    Object.entries(mnemicFlagOverrides ?? {}).filter(([, enabled]) => enabled !== undefined),
  );
  const mnemicFlagsSnapshot = await captureFeatureFlags(db, {
    flagsSnapshot: {
      ...stored,
      flags: { ...stored.flags, ...overrides, read_time_reinforcement: false },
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
    await db.insert(projects).values({ id: projectId, name: `Survival evaluation: ${project.id}` });
    let replayed = 0;

    for (const question of questions) {
      // The frozen dataset orders each project's probes by increasing checkpoint.
      const cutoff = project.sessions.findIndex(({ id }) => id === question.untilSessionId);
      if (cutoff < 0 || replayed > cutoff + 1) throw Error("INVALID_SURVIVAL_CUTOFF");
      while (replayed <= cutoff) {
        const session = project.sessions[replayed]!;
        const conversation = await createConversation(db, { projectId, title: session.id });
        if (!conversation) throw Error("SURVIVAL_CONVERSATION_NOT_CREATED");
        for (const { id, text } of session.messages) {
          const entered = await enterMessage(db, conversation.id, text, projectId);
          if (entered.kind !== "ok") throw Error("SURVIVAL_EVIDENCE_NOT_RECORDED");
          evidenceByMessage.set(entered.userMessageId, id);
          const written = await runExtractionWriteback(
            db,
            masterKey,
            { projectId, evidenceId: entered.userMessageId, text },
            models,
          );
          callBudget?.throwIfDenied();
          if (written.degraded) throw Error("SURVIVAL_EXTRACTION_DEGRADED");
        }
        replayed++;
      }

      const result = await retrieve(db, masterKey, projectId, question.text, models);
      callBudget?.throwIfDenied();
      const { memories, abstained } = answerMemories(result, projectId);
      rows.push({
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
      });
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
