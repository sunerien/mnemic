import { z } from "zod";
import { benchmarkResolutionProfile } from "./survival-pair-options.js";

const uuid = z.string().uuid();
export const replaySourcesSchema = z
  .array(
    z
      .object({
        anchorVersionId: uuid,
        observationId: uuid,
        sourceEvidenceId: z.string(),
      })
      .strict(),
  )
  .max(benchmarkResolutionProfile.topK);

// Each run has its own observation identities. Both reviewers pass ranked,
// normalized version IDs and the position of each visible source (-1 if absent).
export function createReplayValidator() {
  const sources = new Map<string, string>();
  const sourceByObservation = new Map<string, string>();
  const observationBySource = new Map<string, string>();
  return (
    replay: z.infer<typeof replaySourcesSchema> | undefined,
    versions: string[],
    anchorSources: string[],
    positionOf: (evidenceId: string) => number,
  ) => {
    // One message can support multiple versions, but each version has a single source.
    const positions = anchorSources.map((source, rank) => {
      const version = versions[rank]!;
      const position = positionOf(source);
      if (position < 0 || (sources.has(version) && sources.get(version) !== source))
        throw Error("INVALID_BENCHMARK_SOURCE");
      sources.set(version, source);
      return position;
    });
    // An empty replay delivers no evidence, even when retrieval selected anchors.
    if (!replay) return anchorSources;
    let rank = -1;
    for (const { anchorVersionId, observationId, sourceEvidenceId } of replay) {
      const anchor = anchorVersionId.toLowerCase();
      const position = versions.indexOf(anchor);
      const id = observationId.toLowerCase();
      // Ingest deduplicates by evidence within a normalized belief group.
      const source = anchor + ":" + sourceEvidenceId;
      const index = positionOf(sourceEvidenceId);
      if (
        index < 0 ||
        position <= rank ||
        index < positions[position]! ||
        (sourceByObservation.has(id) && sourceByObservation.get(id) !== source) ||
        (observationBySource.has(source) && observationBySource.get(source) !== id)
      )
        throw Error("INVALID_BENCHMARK_REPLAY_SOURCE");
      rank = position;
      sourceByObservation.set(id, source);
      observationBySource.set(source, id);
    }
    return replay.map((entry) => entry.sourceEvidenceId);
  };
}
