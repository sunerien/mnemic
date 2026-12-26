import { z } from "zod";
const positive = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/)
  .refine((s) => Number(s) <= 2147483647);
export const ProfileQuery = z.object({ revision: positive.optional() }).strict();
export const HistoryQuery = z
  .object({
    before: positive.optional(),
    limit: z
      .string()
      .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
      .optional(),
  })
  .strict();
export const CompileBody = z.object({ confirm: z.literal(true) }).strict();
export const CompileReceipt = z.object({ task_id: z.string().uuid() }).strict();
