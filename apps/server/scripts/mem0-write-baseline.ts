import { z } from "zod";
import { createBaselineEmbedder, rankByCosine } from "./baseline-embeddings.js";
import { buildMemoryBenchmark } from "./memory-benchmark.js";

const optionsSchema = z.object({ candidateLimit: z.number().int().positive().safe() }).strict();
const extractedFacts = z.array(z.string().trim().min(1));
const operationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("ADD") }).strict(),
  z.object({ operation: z.literal("UPDATE"), targetId: z.string().min(1) }).strict(),
  z.object({ operation: z.literal("DELETE"), targetId: z.string().min(1) }).strict(),
  z.object({ operation: z.literal("NOOP") }).strict(),
]);

type Candidate = Readonly<{ id: string; text: string }>;
type Memory = Candidate & Readonly<{ sourceSessionId: string }>;
type Decision = {
  fact: string;
  operation: z.infer<typeof operationSchema>["operation"];
  memoryId: string | null;
};
export type Mem0Model = {
  extract(messages: readonly string[]): unknown | Promise<unknown>;
  embed(text: string): readonly number[] | Promise<readonly number[]>;
  classify(fact: string, candidates: readonly Candidate[]): unknown | Promise<unknown>;
};

type Session = ReturnType<typeof buildMemoryBenchmark>["projects"][number]["sessions"][number];
type EmbeddedMemory = { memory: Memory; vector: number[] };
type Snapshot = { sessionId: string; decisions: Decision[]; entries: EmbeddedMemory[] };

export function createMem0Replay(model: Mem0Model, candidateLimit: number) {
  const embed = createBaselineEmbedder((text) => model.embed(text));
  let nextId = 1;

  function createProject() {
    const active = new Map<string, EmbeddedMemory>();
    const snapshots: Snapshot[] = [];

    async function ingest(session: Session): Promise<Snapshot> {
      const messages = Object.freeze(session.messages.map(({ text }) => text));
      const facts = extractedFacts.parse(await model.extract(messages));
      const decisions: Decision[] = [];
      for (const fact of facts) {
        const vector = await embed(fact);
        const nearest = rankByCosine(vector, [...active.values()]).slice(0, candidateLimit);
        const candidates = Object.freeze(
          nearest.map(({ memory: { id, text } }) => Object.freeze({ id, text })),
        );
        const decision = operationSchema.parse(await model.classify(fact, candidates));
        let memoryId = null;
        switch (decision.operation) {
          case "ADD":
            memoryId = `memory-${nextId++}`;
            break;
          case "UPDATE":
          case "DELETE":
            if (!candidates.some(({ id }) => id === decision.targetId)) {
              throw Error("INVALID_MEM0_TARGET");
            }
            memoryId = decision.targetId;
            break;
          case "NOOP":
            break;
        }
        if (memoryId !== null) {
          if (decision.operation === "DELETE") {
            active.delete(memoryId);
          } else {
            const memory = Object.freeze({ id: memoryId, text: fact, sourceSessionId: session.id });
            active.set(memoryId, { memory, vector });
          }
        }
        decisions.push({ fact, operation: decision.operation, memoryId });
      }
      return { sessionId: session.id, decisions, entries: [...active.values()] };
    }

    return {
      // Each call supplies a prefix of this project's ordered sessions.
      async through(sessions: readonly Session[]) {
        for (const session of sessions.slice(snapshots.length)) {
          snapshots.push(await ingest(session));
        }
        return snapshots[sessions.length - 1];
      },
      records() {
        return snapshots.map(({ sessionId, decisions, entries }) => ({
          sessionId,
          decisions,
          memories: entries.map(({ memory }) => memory),
        }));
      },
    };
  }

  return { embed, createProject };
}

export async function runMem0WriteBaseline(input: unknown, model: Mem0Model) {
  const { candidateLimit } = optionsSchema.parse(input);
  const benchmark = buildMemoryBenchmark();
  const replay = createMem0Replay(model, candidateLimit);
  const projects = [];
  for (const project of benchmark.projects) {
    const writer = replay.createProject();
    await writer.through(project.sessions);
    projects.push({ projectId: project.id, sessions: writer.records() });
  }

  return { schemaVersion: 1, datasetId: benchmark.datasetId, candidateLimit, projects };
}
