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
type Mem0Model = {
  extract(messages: readonly string[]): unknown | Promise<unknown>;
  embed(text: string): readonly number[] | Promise<readonly number[]>;
  classify(fact: string, candidates: readonly Candidate[]): unknown | Promise<unknown>;
};

export async function runMem0WriteBaseline(input: unknown, model: Mem0Model) {
  const { candidateLimit } = optionsSchema.parse(input);
  const benchmark = buildMemoryBenchmark();
  const embed = createBaselineEmbedder((text) => model.embed(text));
  const projects: {
    projectId: string;
    sessions: { sessionId: string; decisions: Decision[]; memories: Memory[] }[];
  }[] = [];
  let nextId = 1;

  for (const project of benchmark.projects) {
    const active = new Map<string, { memory: Memory; vector: number[] }>();
    const sessions: (typeof projects)[number]["sessions"] = [];
    for (const session of project.sessions) {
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
      sessions.push({
        sessionId: session.id,
        decisions,
        memories: [...active.values()].map(({ memory }) => memory),
      });
    }
    projects.push({ projectId: project.id, sessions });
  }

  return { schemaVersion: 1, datasetId: benchmark.datasetId, candidateLimit, projects };
}
