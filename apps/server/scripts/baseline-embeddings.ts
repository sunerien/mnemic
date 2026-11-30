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

type Embed = (text: string) => readonly number[] | Promise<readonly number[]>;

export function createBaselineEmbedder(embed: Embed) {
  let dimensions: number | undefined;
  return async (text: string) => {
    const vector = unitVector(await embed(text));
    dimensions ??= vector.length;
    if (vector.length !== dimensions) throw Error("INCOMPATIBLE_BENCHMARK_EMBEDDING");
    return vector;
  };
}

export function rankByCosine<T extends { vector: readonly number[] }>(
  query: readonly number[],
  candidates: readonly T[],
) {
  return candidates
    .map((candidate) => ({
      candidate,
      score: candidate.vector.reduce((sum, value, axis) => sum + value * query[axis]!, 0),
    }))
    .sort((a, b) => b.score - a.score)
    .map(({ candidate }) => candidate);
}
