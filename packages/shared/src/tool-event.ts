import { z } from "zod";

export const FileToolName = z.enum(["read_file", "write_file", "list_dir"]);
export const ToolResultStatus = z.enum(["started", "succeeded", "failed", "denied"]);
const id = z.string().uuid().toLowerCase();
/** Local report only. No execution arguments, raw paths, file data or OS errors. */
export const ToolEventSchema = z
  .object({
    event_id: id,
    call_id: id,
    project_id: id,
    conversation_id: id,
    tool_name: FileToolName,
    target_path_hash: z.string().regex(/^[0-9a-f]{64}$/),
    result_status: ToolResultStatus,
  })
  .strict();
export type ToolEvent = z.infer<typeof ToolEventSchema>;
