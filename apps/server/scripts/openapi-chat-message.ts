import { z } from "zod";
import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { ProblemDetailsSchema } from "@mnemic/shared";
import { ChatMessageInputSchema } from "@mnemic/shared/file-context";
import { ChatMessageParamsSchema, JsonChatReplySchema } from "../src/contracts/chat-message.js";

export function registerJsonMessagePath(registry: OpenAPIRegistry) {
  const input = registry.register("ChatMessageInput", ChatMessageInputSchema);
  const output = registry.register("JsonChatReply", JsonChatReplySchema);
  const problem = registry.register("ProblemDetails", ProblemDetailsSchema);
  const headers = z.object({ "x-request-id": z.string() });
  const error = (description: string, retry = false) => ({
    description,
    headers: retry
      ? headers.extend({
          "Retry-After": z
            .string()
            .regex(/^[1-9]\d*$/)
            .optional(),
        })
      : headers,
    content: { "application/problem+json": { schema: problem } },
  });
  registry.registerPath({
    method: "post",
    path: "/projects/{projectId}/conversations/{id}/messages",
    operationId: "sendJsonChatMessage",
    tags: ["Conversations"],
    summary: "Admit user/file Evidence and save a complete JSON answer",
    description:
      "Requires database, master key and global operator Bearer; absent dependencies mean route404. UUID paths normalized to lowercase, both project and conversation must match before busy state or admission. Query ignored, strict body. text is 1–8000 characters, not trimmed. Attachments are client-declared relative paths and UTF8 text, never server file reads. Runtime refinements reject sensitive/escaping paths, duplicate paths, invalid Unicode/control bytes, more than8 files or8 directories, more than16 total entries, single content above16KiB or total above64KiB. Generated structure does not fully encode these refinements. User text is stored as supplied; only file path/content is sanitized before storage/prompt. Never submit credentials in user text. File Evidence is separately anchored to the physical user message and assigned PROJECT_FILE authority by trusted writeback, not by model/client labels. Sanitization is not complete secret detection or prompt-injection prevention. Evidence admission plus durable outbox is atomic; inherited history is validated before admission. Formal entry uses queued extraction; library builds without a queue retain in-process writeback. A successful answer does not prove extraction/indexing finished. Retrieval may call paid embedding, then chat may call a paid model; SDK retries and later extraction can add invocations. Retrieval errors, including embedding quota denial, degrade to an ungrounded answer; abstained refers to memory retrieval, not a promise the generated answer is empty or unknown. Response contains complete answer and selected citations, no token stream; history_included describes model history. message_id identifies the persisted assistant message, whose stored references contain only version IDs; citation value is required arbitrary JSON including null. Unlike SSE, this legacy JSON route has no generation ID, cancellation receipt, explicit deadline, no-store guarantee or distributed serialization. Concurrent JSON sends may overlap. HTTP disconnect does not establish upstream cancellation. After Evidence admission, chat/config/quota/database/save failures can leave user/file Evidence and queued work without an assistant reply; some409 responses can occur after paid work. The existing error boundary also forwards nonretryable SDK HTTP statuses, including upstream400/401/403/422/429, after Evidence admission. These are not reliable proof of local validation/auth rejection. Upstream4xx detail uses the error message as supplied; only5xx detail is fixed. Other upstream error statuses use the default problem response; Retry-After is conditional (local budget/quota), not guaranteed for provider failures. Repeating the same request creates new Evidence; no idempotency key or automatic retry. Ordinary CORS applies, Origin is not universally rejected.",
    request: {
      params: ChatMessageParamsSchema,
      body: {
        description:
          "Optional skill supplies a per-turn formatting preference and a local tool list. It cannot authorize a call or create Evidence. Only sanitized instructions and tool names are projected into the model prompt. Never include secrets.",
        required: true,
        content: {
          "application/json": {
            schema: input,
            example: {
              text: "Summarize the attached project note.",
              attachments: [
                {
                  kind: "file",
                  path: "README.md",
                  content: "The offline example uses PostgreSQL.",
                  truncated: false,
                },
              ],
            },
          },
        },
      },
    },
    responses: {
      default: error(
        "Other forwarded upstream HTTP error statuses use the same problem shape. Evidence and model work may already exist. 4xx detail can contain the upstream error message; 5xx detail is fixed. No automatic retry.",
      ),
      200: {
        description: "Complete saved assistant answer; does not acknowledge extraction completion.",
        headers,
        content: { "application/json": { schema: output } },
      },
      400: error(
        "Invalid path/body or malformed JSON, or upstream model400 after admission; field errors only for local schema validation.",
      ),
      401: error(
        "Local Bearer rejection is before parsing/data/models. An upstream model401 can instead occur after Evidence admission; UNAUTHORIZED alone cannot distinguish them.",
      ),
      404: error(
        "Missing/foreign conversation, route unavailable without DB/master key, or upstream model404 after admission.",
      ),
      409: error(
        "Archived/busy/closing conversation or corrupt inherited/file history; a concurrent archive can also prevent saving an already generated answer. Upstream model409 may also be forwarded.",
      ),
      413: error(
        "Request body exceeds server limit, or upstream model413 is forwarded after admission.",
      ),
      415: error(
        "Unsupported media type locally, or upstream model415 after admission. text/plain parses but fails object validation with400.",
      ),
      429: error(
        "HTTP request budget before admission (RATE_LIMITED), or chat daily model quota after Evidence admission (MODEL_QUOTA_EXCEEDED). A forwarded upstream429 is also possible and need not include Retry-After. Embedding quota errors may instead degrade retrieval. No automatic resend.",
        true,
      ),
      500: error(
        "Fixed server/config/model/storage failure; admitted Evidence or paid work may already exist. Internal exception payloads not returned.",
      ),
      503: error(
        "Chat model quota admission unavailable (MODEL_QUOTA_UNAVAILABLE with Retry-After), or forwarded upstream503 (INTERNAL_ERROR without a guaranteed retry header). Evidence may already exist. Retry-After is not permission to replay.",
        true,
      ),
    },
  });
}
