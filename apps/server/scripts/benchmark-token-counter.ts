import { z } from "zod";

// Version the role/content encoding and special-token policy together.
export const counterAlgorithm = "role-content-v1";
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
// Bound template overhead before replay so it cannot overflow an otherwise safe token count.
const framing = z
  .number()
  .int()
  .min(0)
  .max(2 ** 31 - 1);
export const tokenCounterSchema = z
  .object({
    algorithm: z.literal(counterAlgorithm),
    tokenizerSha256: sha256,
    tokenizerConfigSha256: sha256,
    perMessageTokens: framing,
    replyTokens: framing,
  })
  .strict();
