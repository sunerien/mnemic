import type { FeatureFlags } from "@mnemic/shared/flags";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import { answerMemories, type AnswerMemory } from "../src/chat/answer-memory.js";
import { buildChatSystemPrompt } from "../src/chat/prompt.js";
import { enterMessage } from "../src/chat/respond.js";
import { createConversation } from "../src/chat/service.js";
import { runExtractionWriteback } from "../src/chat/writeback.js";
import {
  beliefs,
  beliefVersions,
  observations,
  projects,
  retrievalTraces,
} from "../src/db/schema.js";
import { resolveProviderRerankerConfig } from "../src/providers/reranker.js";
import { readFeatureFlags } from "../src/flags/repository.js";
import { captureFeatureFlags } from "../src/flags/runtime.js";
import { extractCandidates } from "../src/extraction/extractor.js";
import { processCandidate } from "../src/gate/pipeline.js";
import { recordCandidate } from "../src/ingest/ingest.js";
import { resolveModel, type ResolveOptions } from "../src/providers/slots.js";
import { indexBeliefVersion } from "../src/retrieval/embed.js";
import type { ProviderFactory } from "../src/providers/factory.js";
import { retrieve, type RetrievalCandidate } from "../src/retrieval/search.js";
import { answerWithBudget, type ContextModel } from "./benchmark-answer.js";
import type { ModelCallBudget } from "./benchmark-call-budget.js";
import { checkBenchmarkReranker, checkResolutionFlags } from "./benchmark-options.js";
import { buildMemoryBenchmark } from "./memory-benchmark.js";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";
import { benchmarkDecayExperiment, benchmarkResolutionProfile } from "./survival-pair-options.js";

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
  requireQueryEmbedding?: boolean;
  /** Only trusted benchmark callers can select a stored Score capability. */
  rerankerProviderId?: string;
};

// The online path tolerates Score failures. A benchmark must never grade the
// fallback order as a successful intervention. One request ranks the entire pool.
async function requireAppliedScore(db: PostgresJsDatabase, projectId: string, traceId: string) {
  const [trace] = await db
    .select({ status: sql<string>`${retrievalTraces.candidates} #>> '{0,reranker,status}'` })
    .from(retrievalTraces)
    .where(and(eq(retrievalTraces.projectId, projectId), eq(retrievalTraces.id, traceId)));
  if (trace?.status !== "applied") throw Error("BENCHMARK_RERANK_FAILED");
}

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

// Only called for fresh, sequential synthetic projects. Index the first version
// and keep subsequent admitted observations for retrieval-time policy replay.
async function writeAnchor(
  db: PostgresJsDatabase,
  masterKey: Buffer,
  source: { projectId: string; conversationId: string; evidenceId: string; text: string },
  models: ResolveOptions,
) {
  const { projectId, conversationId, evidenceId, text } = source;
  const { model } = await resolveModel(db, masterKey, "extraction", {
    ...models,
    usageContext: { projectId, conversationId, purpose: "extraction" },
  });
  const extraction = await extractCandidates(model, text);
  if (extraction.degraded) return extraction;
  for (const candidate of extraction.candidates) {
    const gate = await processCandidate(db, projectId, candidate, evidenceId, models);
    if (gate.decision !== "WRITE") continue;
    await recordCandidate(db, projectId, gate.candidate, evidenceId, {
      indexEmbedding: (args) => indexBeliefVersion(db, masterKey, args, models),
    });
  }
  return extraction;
}

function replaySources(memories: AnswerMemory[], evidenceByMessage: ReadonlyMap<string, string>) {
  return memories.map((memory) => {
    if (memory.belief_version_id !== null) throw Error("INVALID_BENCHMARK_REPLAY_SOURCE");
    const { anchor_version_id, observation_id, evidence_id } = memory.provenance;
    const sourceEvidenceId = evidenceByMessage.get(evidence_id);
    if (!sourceEvidenceId) throw Error("INVALID_BENCHMARK_REPLAY_SOURCE");
    return { anchorVersionId: anchor_version_id, observationId: observation_id, sourceEvidenceId };
  });
}

export async function runMnemicReplay(
  scope: "SURVIVAL" | "BENCHMARK",
  options: {
    inputTokenBudget: number;
    questionIds?: string[] | undefined;
    resolutionExperiment?: "write" | "read" | undefined;
    mnemicFlagOverrides?: { [K in keyof FeatureFlags]?: boolean | undefined } | undefined;
  },
  dependencies: ReplayDependencies,
) {
  const { inputTokenBudget, questionIds, mnemicFlagOverrides } = options;
  const {
    db,
    masterKey,
    providerName,
    factory,
    answerModel,
    callBudget,
    requireQueryEmbedding = false,
  } = dependencies;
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
  const reinforce = overrides.read_time_reinforcement === true;
  const experiment = options.resolutionExperiment;
  const readTime = experiment === "read";
  checkResolutionFlags(experiment, reinforce);
  const decay = benchmarkDecayExperiment(scope, experiment, overrides.decay);
  checkBenchmarkReranker(overrides.reranker, experiment, !!callBudget);
  const provider = overrides.reranker
    ? z.string().uuid().safeParse(dependencies.rerankerProviderId)
    : undefined;
  if (provider && !provider.success) throw Error("INVALID_BENCHMARK_RERANKER");
  const stored = await readFeatureFlags(db);
  const mnemicFlagsSnapshot = await captureFeatureFlags(
    db,
    {
      flagsSnapshot: {
        ...stored,
        flags: {
          ...stored.flags,
          ...overrides,
          read_time_reinforcement: reinforce,
          ...(experiment ? { read_time_resolution: readTime } : {}),
        },
      },
    },
    { readTimeResolution: readTime, decay: !!decay, reranker: !!provider },
  );
  // Pin one credential and revision across all project cutoffs. Only the public
  // identity below leaves this run, even if a provider changes during replay.
  const score = provider ? await resolveProviderRerankerConfig(db, masterKey, provider.data) : null;
  if (provider && !score) throw Error("RERANKER_PROVIDER_UNCONFIGURED");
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
    replay?: ReturnType<typeof replaySources>;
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
    let decayAsOf: string | undefined;
    for (const { question, index, cutoff } of schedule.sort((a, b) => a.cutoff - b.cutoff)) {
      if (cutoff < 0) throw Error("INVALID_" + scope + "_CUTOFF");
      const advancing = replayed <= cutoff;
      while (replayed <= cutoff) {
        const session = project.sessions[replayed]!;
        const conversation = await createConversation(db, { projectId, title: session.id });
        if (!conversation) throw Error(scope + "_CONVERSATION_NOT_CREATED");
        for (const { id, text } of session.messages) {
          const entered = await enterMessage(db, conversation.id, text, projectId);
          if (entered.kind !== "ok") throw Error(scope + "_EVIDENCE_NOT_RECORDED");
          evidenceByMessage.set(entered.userMessageId, id);
          const source = { projectId, evidenceId: entered.userMessageId, text };
          const written = readTime
            ? await writeAnchor(
                db,
                masterKey,
                { ...source, conversationId: conversation.id },
                models,
              )
            : await runExtractionWriteback(db, masterKey, source, models);
          callBudget?.throwIfDenied();
          if (written.degraded) throw Error(scope + "_EXTRACTION_DEGRADED");
        }
        replayed++;
      }

      // Project from the database clock once per visible prefix. Do not advance valid time.
      if (decay && advancing) {
        const [clock] = await db.execute<{ instant: string }>(sql`
          select to_char((clock_timestamp() at time zone 'UTC') +
            ${decay.idleDays}::integer * interval '24 hours',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as instant`);
        decayAsOf = clock!.instant;
      }
      const result = await retrieve(db, masterKey, projectId, question.text, {
        ...models,
        requireQueryEmbedding,
        ...(score ? { reranker: score.config } : {}),
        ...(decay
          ? {
              salienceDecay: {
                asOf: decayAsOf,
                halfLifeDays: decay.halfLifeDays,
                weight: decay.weight,
              },
            }
          : {}),
        ...(experiment
          ? {
              fusion: benchmarkResolutionProfile.fusion,
              topK: benchmarkResolutionProfile.topK,
              readTimeResolution: readTime,
            }
          : {}),
        ...(question.queryValidAt != null ? { validAt: question.queryValidAt } : {}),
      }).catch((error: unknown) => {
        // Score wraps admission errors. Preserve the shared budget failure.
        callBudget?.throwIfDenied();
        throw error;
      });
      callBudget?.throwIfDenied();
      if (score && !result.abstained) await requireAppliedScore(db, projectId, result.traceId);
      if (readTime && !result.readTimeContext) throw Error("MISSING_BENCHMARK_REPLAY");
      const { memories } = answerMemories(result, projectId);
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
        retrievalAbstained: result.abstained,
        ...(readTime ? { replay: replaySources(memories, evidenceByMessage) } : {}),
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
    ...(experiment ? { resolutionProfile: benchmarkResolutionProfile.id } : {}),
    ...(decay ? { decayProfile: decay.id } : {}),
    ...(score
      ? {
          rerankerProfile: {
            providerId: score.providerId,
            revision: score.revision,
            model: score.modelId,
          },
        }
      : {}),
    inputTokenBudget,
    mnemicFlagsSnapshot,
    rows,
  };
}
