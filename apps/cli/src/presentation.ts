import { ApiError, type ChatReply, type BeliefDetail } from "@mnemic/shared";
import { SessionError } from "./chat-session.js";
import { FileReferenceError } from "./file-references.js";

export function terminalText(text: string, multiline = false): string {
  return text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, (char) =>
    multiline && char === "\n" ? "\n" : " ",
  );
}
/** Quote a command faithfully: invisible controls must be visible, not silently removed. */
export function terminalLiteral(text: string): string {
  return JSON.stringify(text).replace(
    /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
export function valueText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "未提供");
}

export function formatReply(
  reply: ChatReply,
  answer = reply.answer,
  hasFiles = false,
  hasSkill = false,
): string {
  const lines = [
    reply.abstained
      ? hasFiles
        ? "未召回跨会话记忆；已提供项目文件上下文。"
        : reply.history_included
          ? "未召回跨会话记忆；已提供会话历史。"
          : hasSkill
            ? "未召回跨会话记忆，已提供技能格式。"
            : "不记得：没有足够的相关记忆。"
      : "",
    terminalText(answer, true),
  ];
  for (const memory of reply.memories) {
    lines.push(
      terminalText(
        memory.belief_version_id === null
          ? `引用 ${memory.belief_id} / Observation ${memory.provenance.observation_id} / Evidence ${memory.provenance.evidence_id}`
          : `引用 ${memory.belief_id} / 版本 ${memory.belief_version_id}`,
      ),
    );
    lines.push(
      terminalText(
        `  ${memory.subject} / ${memory.attribute} = ${valueText(memory.value).slice(0, 240)}`,
      ),
    );
  }
  return lines.filter(Boolean).join("\n");
}
export function formatMemory(memory: BeliefDetail): string {
  const lines = [
    terminalText(`记忆 ${memory.id} [${memory.status}]`),
    terminalText(`${memory.subject} / ${memory.attribute}`),
    "当前值：" + terminalText(valueText(memory.current_value), true),
  ];
  for (const version of memory.versions) {
    lines.push(
      terminalText(
        `版本 ${version.id} · 记录于 ${version.recorded_from}${version.recorded_to ? "（历史）" : ""}`,
      ),
    );
    lines.push(
      version.source
        ? terminalText(
            `来源会话 ${version.source.conversation_id} · 消息 ${version.source.message_id} · Observation ${version.source.observation_id}`,
          )
        : "来源未记录",
    );
  }
  return lines.join("\n");
}
export function chatFailure(error: unknown): string {
  if (error instanceof FileReferenceError)
    return error.code === "cancelled"
      ? "已取消文件引用，本次未发送。"
      : `文件引用失败（${error.code}），本次未发送；请检查项目根、路径、文件类型或减少引用，输入已保留。`;
  if (error instanceof SessionError) return error.message;
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return "鉴权被拒绝，请检查 MNEMIC_AUTH_TOKEN";
    if (error.status === 404) return "项目、会话或记忆不存在，请核对 ID";
    if (error.status === 409) return "会话已归档或状态冲突，请核对历史引用后使用 resume 或新建会话";
  }
  return "请求失败、超时或响应不兼容；服务端可能已收到消息，不会自动重试";
}
