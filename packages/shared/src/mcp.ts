import { z } from "zod";

const id = z.string().uuid().toLowerCase();
export const McpRetainSchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .refine((s) => !s.includes("\0") && !/\p{Cs}/u.test(s)),
    confirm: z.literal(true),
  })
  .strict();
export const McpDeleteSchema = z.object({ id, confirm: z.literal(true) }).strict();
export const McpDecisionSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("SKIP") }).strict(),
  z.object({ decision: z.literal("PENDING"), pending_id: id }).strict(),
  z
    .object({
      decision: z.literal("WRITE"),
      route: z.enum(["created", "merged", "skipped", "conflict"]),
      observation_id: id.nullable(),
      belief_id: id.nullable(),
    })
    .strict(),
]);
export type McpWriteInput =
  z.infer<typeof McpDeleteSchema> | z.infer<typeof McpRetainSchema> | { confirm: false };
export type McpDecision = z.infer<typeof McpDecisionSchema>;
export const McpReceiptSchema = z
  .object({ project_id: id, evidence_id: id, decisions: z.array(McpDecisionSchema) })
  .strict();
