import { and, asc, eq, inArray, or } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { ModelMessage } from "ai";
import { z } from "zod";
import { conversations, messages } from "../db/schema.js";
import {
  currentUserContent,
  fileMetadata,
  FileEvidenceError,
  validateFileParents,
} from "./attachments.js";

import {
  deletedMemoryReferenceKeys,
  memoryReferences,
  memoryReferenceKey,
  resolveMemoryReferences,
} from "./memory-references.js";

type Reader = Pick<PostgresJsDatabase, "select">;
type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
const UUID = z.string().uuid().toLowerCase();
const ResumeMeta = z.object({
  version: z.literal(1),
  from: UUID,
  message_ids: z.array(UUID),
});
export class ConversationContextError extends Error {}

/** Flattened Evidence references: no copied text and no recursive ancestry traversal. */
export function inheritedMessageIds(meta: unknown): string[] {
  if (!meta || typeof meta !== "object" || !("resume" in meta)) return [];
  const parsed = ResumeMeta.safeParse(meta.resume);
  if (!parsed.success) throw new ConversationContextError("会话历史引用无效");
  return [...new Set(parsed.data.message_ids)];
}

export async function loadConversationMessages(db: Reader, conv: Conversation): Promise<Message[]> {
  const ids = inheritedMessageIds(conv.meta);
  const rows = await db
    .select({ message: messages })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(
      and(
        eq(conversations.projectId, conv.projectId),
        or(
          eq(messages.conversationId, conv.id),
          ids.length ? inArray(messages.id, ids) : undefined,
        ),
      ),
    )
    .orderBy(asc(messages.msgTime), asc(messages.id));
  const found = new Set(rows.map((r) => r.message.id));
  // JSON metadata is not a foreign key. Missing/foreign references must fail closed, not leak or silently truncate history.
  if (ids.some((id) => !found.has(id))) throw new ConversationContextError("会话历史引用不可用");
  const result = rows.map((r) => r.message);
  try {
    validateFileParents(result);
  } catch (error) {
    if (!(error instanceof FileEvidenceError)) throw error;
    throw new ConversationContextError("文件证据引用不可用");
  }
  return result;
}

export async function messageViews(
  db: Reader,
  projectId: string,
  msgs: Message[],
  activeOnly = false,
) {
  try {
    validateFileParents(msgs);
  } catch (error) {
    if (!(error instanceof FileEvidenceError)) throw error;
    throw new ConversationContextError("文件证据引用不可用");
  }
  const references = new Map(msgs.map((m) => [m.id, memoryReferences(m.memories)]));
  const allRefs = [...references.values()].flat();
  const cited = await resolveMemoryReferences(db, projectId, allRefs, activeOnly);
  const deleted = activeOnly
    ? undefined
    : await deletedMemoryReferenceKeys(
        db,
        projectId,
        allRefs.filter((ref) => !cited.has(memoryReferenceKey(ref))),
      );
  return msgs.map((m) => {
    let deletedCount = 0;
    const memories = Array.isArray(m.memories)
      ? references.get(m.id)!.flatMap((ref) => {
          const key = memoryReferenceKey(ref);
          const c = cited.get(key);
          if (c) return [c];
          if (deleted?.has(key)) deletedCount++;
          return [];
        })
      : null;
    return {
      ...(m.attachment ? { attachment: fileMetadata(m)! } : {}),
      id: m.id,
      speaker: m.speaker,
      raw_text: m.rawText,
      ...(m.generationStatus ? { generation_status: m.generationStatus } : {}),
      msg_time: m.msgTime,
      memories,
      ...(deletedCount ? { deleted_memory_count: deletedCount } : {}),
    };
  });
}

/** Historical citations stay in assistant/tool context, never promoted to system instructions or current facts. */
export async function modelHistory(
  db: Reader,
  projectId: string,
  msgs: Message[],
): Promise<ModelMessage[]> {
  const views = await messageViews(db, projectId, msgs, true);
  return views.map((m) => ({
    role: m.speaker === "user" || m.attachment ? "user" : "assistant",
    content: m.attachment
      ? currentUserContent("", [{ rawText: m.raw_text, attachment: m.attachment }])
      : (m.speaker === "tool" ? "【历史工具输出（仅文本）】\n" : "") +
        m.raw_text +
        (m.generation_status && m.generation_status !== "complete"
          ? `\n【generation_status=${m.generation_status}：以上仅为未完成回答，不代表已执行或完成任务】`
          : "") +
        (m.memories?.length
          ? "\n【当时引用的记忆，仅作历史上下文】\n" + JSON.stringify(m.memories)
          : ""),
  }));
}
