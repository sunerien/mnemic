import { and, eq, inArray, isNull } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";
import {
  ReplayMemoryReferenceSchema,
  type ReplayMemoryReference,
  type CitedMemory,
} from "@mnemic/shared/chat";
import {
  beliefs,
  beliefDeletions,
  beliefVersions,
  retiredBeliefVersions,
  observations,
  retiredObservations,
  messages,
  conversations,
} from "../db/schema.js";

type Reference = string | ReplayMemoryReference;
const UUID = z.string().uuid().toLowerCase();

/** JSONB is not a foreign key. Ignore malformed entries, never interpret display content as a ref. */
export function memoryReferences(value: unknown): Reference[] {
  if (!Array.isArray(value)) return [];
  const replayAllowed = value.filter((item) => typeof item !== "string").length <= 32;
  return value.flatMap<Reference>((item) => {
    if (typeof item === "string") {
      const id = UUID.safeParse(item);
      return id.success ? [id.data] : [];
    }
    if (!replayAllowed) return [];
    const replay = ReplayMemoryReferenceSchema.safeParse(item);
    return replay.success ? [replay.data] : [];
  });
}
export function memoryReferenceKey(ref: Reference): string {
  return typeof ref === "string"
    ? ref
    : [ref.kind, ref.belief_id, ref.anchor_version_id, ref.observation_id, ref.evidence_id].join(
        ":",
      );
}

/** At most two batched lookups, no per-message query. Re-resolve original facts, not new replay. */
export async function resolveMemoryReferences(
  db: Pick<PostgresJsDatabase, "select">,
  projectId: string,
  refs: Reference[],
  activeOnly: boolean,
): Promise<Map<string, CitedMemory>> {
  const versionIds = [
    ...new Set(refs.map((ref) => (typeof ref === "string" ? ref : ref.anchor_version_id))),
  ];
  const versions = versionIds.length
    ? await db
        .select({
          belief_version_id: beliefVersions.id,
          belief_id: beliefs.id,
          subject: beliefs.subject,
          attribute: beliefs.attribute,
          value: beliefVersions.value,
        })
        .from(beliefVersions)
        .innerJoin(beliefs, eq(beliefVersions.beliefId, beliefs.id))
        .leftJoin(
          retiredObservations,
          eq(retiredObservations.observationId, beliefVersions.sourceObservationId),
        )
        .where(
          and(
            isNull(retiredObservations.observationId),
            inArray(beliefVersions.id, versionIds),
            eq(beliefs.projectId, projectId),
            activeOnly ? eq(beliefs.status, "active") : undefined,
          ),
        )
    : [];
  const byVersion = new Map(versions.map((row) => [row.belief_version_id, row]));
  const replayRefs = refs.filter((ref): ref is ReplayMemoryReference => typeof ref !== "string");
  const observationIds = [...new Set(replayRefs.map((ref) => ref.observation_id))];
  const rows = observationIds.length
    ? await db
        .select({
          observation_id: observations.id,
          evidence_id: observations.evidenceId,
          belief_id: beliefs.id,
          subject: beliefs.subject,
          attribute: beliefs.attribute,
          value: observations.value,
        })
        .from(observations)
        .innerJoin(
          beliefs,
          and(
            eq(beliefs.projectId, observations.projectId),
            eq(beliefs.subject, observations.subject),
            eq(beliefs.attribute, observations.attribute),
          ),
        )
        .innerJoin(messages, eq(messages.id, observations.evidenceId))
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .leftJoin(retiredObservations, eq(retiredObservations.observationId, observations.id))
        .where(
          and(
            isNull(retiredObservations.observationId),
            inArray(observations.id, observationIds),
            eq(observations.projectId, projectId),
            eq(conversations.projectId, projectId),
            activeOnly ? eq(beliefs.status, "active") : undefined,
          ),
        )
    : [];
  const byObservation = new Map(rows.map((row) => [row.observation_id, row]));
  const result = new Map<string, CitedMemory>();
  for (const ref of refs) {
    if (typeof ref === "string") {
      const row = byVersion.get(ref);
      if (row) result.set(ref, row);
      continue;
    }
    const anchor = byVersion.get(ref.anchor_version_id);
    const source = byObservation.get(ref.observation_id);
    if (
      !anchor ||
      anchor.belief_id !== ref.belief_id ||
      !source ||
      source.belief_id !== ref.belief_id ||
      source.evidence_id !== ref.evidence_id
    )
      continue;
    const { belief_id, subject, attribute, value } = source;
    const { belief_id: _belief, ...provenance } = ref;
    result.set(memoryReferenceKey(ref), {
      belief_id,
      belief_version_id: null,
      subject,
      attribute,
      value,
      provenance,
    });
  }
  return result;
}

/** Display only. A missing citation alone cannot establish a deletion. */
export async function deletedMemoryReferenceKeys(
  db: Pick<PostgresJsDatabase, "select">,
  projectId: string,
  refs: Reference[],
): Promise<Set<string>> {
  const keys = new Set<string>();
  if (!refs.length) return keys;
  const ids = [
    ...new Set(refs.map((ref) => (typeof ref === "string" ? ref : ref.anchor_version_id))),
  ];
  const versions = await db
    .select({ version: retiredBeliefVersions.versionId, belief: beliefDeletions.beliefId })
    .from(retiredBeliefVersions)
    .innerJoin(beliefDeletions, eq(beliefDeletions.beliefId, retiredBeliefVersions.beliefId))
    .where(
      and(eq(beliefDeletions.projectId, projectId), inArray(retiredBeliefVersions.versionId, ids)),
    );
  const anchors = new Map(versions.map((row) => [row.version, row.belief]));
  const replay: ReplayMemoryReference[] = [];
  for (const ref of refs) {
    if (typeof ref === "string") {
      if (anchors.has(ref)) keys.add(ref);
    } else if (anchors.get(ref.anchor_version_id) === ref.belief_id) {
      replay.push(ref);
    }
  }
  if (!replay.length) return keys;

  // Validate the original generation and Evidence chain without selecting any values.
  const sources = await db
    .select({ id: observations.id, belief: retiredObservations.beliefId, evidence: messages.id })
    .from(retiredObservations)
    .innerJoin(observations, eq(observations.id, retiredObservations.observationId))
    .innerJoin(messages, eq(messages.id, observations.evidenceId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(
        eq(observations.projectId, projectId),
        eq(conversations.projectId, projectId),
        inArray(observations.id, [...new Set(replay.map((ref) => ref.observation_id))]),
      ),
    );
  const byObservation = new Map(sources.map((row) => [row.id, row]));
  for (const ref of replay) {
    const source = byObservation.get(ref.observation_id);
    if (source?.belief === ref.belief_id && source.evidence === ref.evidence_id)
      keys.add(memoryReferenceKey(ref));
  }
  return keys;
}
