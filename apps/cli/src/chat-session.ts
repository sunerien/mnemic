import {
  ApiError,
  type ApiClient,
  type ChatConversation,
  type ChatReply,
  type ConversationMessage,
} from "@mnemic/shared";
import {
  ChatConversationSchema,
  ChatReplySchema,
  ChatCommitSchema,
  ChatResumeSchema,
} from "@mnemic/shared/chat";
import {
  consumeChatStream,
  ChatStreamCancelSchema,
  ChatStreamReadError,
  type ChatStreamEvent,
} from "@mnemic/shared/chat-stream";
import { prepareFileMessage } from "./file-input.js";
import { loadSkills, matchSkill } from "./project-skills.js";
import type { SkillPreference, ProjectAttachment } from "@mnemic/shared/file-context";
import { FileReferenceError, parseFileReferences } from "./file-references.js";

type ChatApi = Pick<
  ApiClient,
  "createConversation" | "sendMessage" | "commitConversation" | "resumeConversation"
> &
  Partial<Pick<ApiClient, "openMessageStream" | "cancelMessageStream" | "getConversation">>;
export class SessionError extends Error {}
/** Persistence confirmation is independent of whether the whole reply reached the terminal. */
export class SessionStreamError extends ChatStreamReadError {
  constructor(
    error: ChatStreamReadError,
    readonly saved: boolean,
  ) {
    super(error.code, error.progress);
  }
}
interface ActiveTurn {
  controller: AbortController;
  generationId?: string;
  requested: boolean;
  cancellation?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  confirmed: boolean;
  sending: boolean;
  hasLocalContext: boolean;
}
export type SessionReply = ChatReply & { generation_status?: "complete" | "interrupted" };

/** 只控制 HTTP 会话生命周期；失败不重试，防止一次输入重复写入 Evidence。 */
export class ChatSession {
  private conversation: ChatConversation | undefined;
  private pending: Promise<unknown> | undefined;
  private closing: Promise<void> | undefined;
  private closed = false;
  private inherited: ConversationMessage[] = [];
  private active: ActiveTurn | undefined;
  private preparing: AbortController | undefined;
  private skills: Awaited<ReturnType<typeof loadSkills>> | undefined;
  private matched: SkillPreference | undefined;
  get activeSkill() {
    return this.matched;
  }
  configureSkills(action: "on" | "off" | "list") {
    return this.run(async () => {
      if (action === "off") {
        this.skills = undefined;
        this.matched = undefined;
        return "项目技能已关闭。";
      }
      if (!this.id || !this.fileRoot) throw new SessionError("请先连接项目并指定项目根目录。");
      try {
        const inventory =
          action === "list" && this.skills ? this.skills : await loadSkills(this.fileRoot);
        if (action === "on") {
          this.skills = inventory;
          this.matched = undefined;
        }
        return [
          this.skills
            ? "已启用项目技能，命中的指令会发送给服务端和模型。"
            : "未启用。审查 skills/ 后用 /skills on 允许发送命中的指令。",
          ...inventory.map(
            ({ name, description, skill }) =>
              name + " · " + description + " · " + (skill.tools.join(", ") || "无工具"),
          ),
          inventory.length ? "" : "未发现技能。",
        ]
          .filter(Boolean)
          .join("\n");
      } catch {
        throw new SessionError("无法加载项目技能，原设置未变。请检查 skills/ 和各 SKILL.md。");
      }
    });
  }
  private uncertain = false;
  private identityListeners = new Set<(id: string | null) => void>();

  constructor(
    private readonly api: ChatApi,
    readonly projectId: string,
    readonly fileRoot?: string,
  ) {
    this.projectId = projectId.toLowerCase();
  }
  get id(): string | null {
    return this.conversation?.id ?? null;
  }
  /** Synchronous boundary notification, including failed transitions before another send can run. */
  subscribeIdentity(listener: (id: string | null) => void): () => void {
    this.identityListeners.add(listener);
    listener(this.id);
    return () => {
      this.identityListeners.delete(listener);
    };
  }
  private setConversation(row: ChatConversation | undefined) {
    this.skills = undefined;
    this.matched = undefined;
    this.conversation = row;
    for (const listener of this.identityListeners) listener(this.id);
  }
  get history(): readonly ConversationMessage[] {
    return this.inherited;
  }
  get generating(): boolean {
    return this.active !== undefined || this.preparing !== undefined;
  }
  /** Do not abort the reader until the server has had a chance to save and acknowledge. */
  interrupt(): void {
    const turn = this.active;
    if (this.preparing) {
      this.preparing.abort();
      return;
    }
    if (!turn || turn.requested) return;
    turn.requested = true;
    if (!turn.sending && turn.hasLocalContext) {
      turn.controller.abort();
      return;
    }
    turn.timer = setTimeout(() => turn.controller.abort(), 10_000);
    this.cancelTurn(turn);
  }
  private cancelTurn(turn: ActiveTurn): void {
    if (!turn.requested || !turn.generationId || turn.cancellation) return;
    const id = turn.generationId;
    turn.cancellation = (async () => {
      try {
        const receipt = ChatStreamCancelSchema.parse(
          await this.api.cancelMessageStream!(this.projectId, this.id!, id),
        );
        if (receipt.generation_id !== id || receipt.message_id !== id)
          throw new Error("mismatched acknowledgement");
        turn.confirmed = true;
      } catch {
        turn.controller.abort();
      }
    })();
  }
  private requireConfirmed(): void {
    if (this.uncertain)
      throw new SessionError(
        "上一轮保存未确认；请先 /resume 当前会话 ID 核对服务端历史，不会自动重发或提交",
      );
  }

  private async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.pending || this.closing || this.closed)
      throw new SessionError("会话正在处理或已退出，请等待当前操作结束");
    const pending = job();
    this.pending = pending;
    try {
      return await pending;
    } finally {
      this.pending = undefined;
    }
  }
  private async ensureConversation(): Promise<ChatConversation> {
    if (!this.conversation) {
      const row = ChatConversationSchema.parse(await this.api.createConversation(this.projectId));
      if (row.project_id !== this.projectId || row.ended_at !== null)
        throw new SessionError("服务端会话与项目不匹配或已提交");
      this.setConversation(row);
      return row;
    }
    return this.conversation;
  }
  private async commit(): Promise<void> {
    this.requireConfirmed();
    if (!this.conversation) return;
    try {
      const row = ChatCommitSchema.parse(await this.api.commitConversation(this.conversation.id));
      if (row.id !== this.conversation.id || row.project_id !== this.projectId || !row.ended_at) {
        throw new SessionError("服务端未确认当前会话提交");
      }
    } catch (error) {
      // 409 can also mean an active stream. Only a scoped read can confirm an earlier commit.
      if (error instanceof ApiError && error.status === 409 && this.api.getConversation) {
        const row = ChatConversationSchema.parse(
          await this.api.getConversation(this.projectId, this.conversation.id),
        );
        if (row.id === this.conversation.id && row.project_id === this.projectId && row.ended_at)
          return;
      }
      throw error;
    }
  }
  start(): Promise<ChatConversation> {
    return this.run(() => this.ensureConversation());
  }
  resume(sourceId: string): Promise<ChatConversation> {
    const parsed = ChatConversationSchema.shape.id.safeParse(sourceId);
    if (!parsed.success) return Promise.reject(new SessionError("恢复参数非法：请提供会话 UUID"));
    const id = parsed.data.toLowerCase();
    return this.run(async () => {
      const row = ChatResumeSchema.parse(
        await this.api.resumeConversation(this.projectId, id, this.conversation?.id),
      );
      if (
        row.project_id !== this.projectId ||
        row.resumed_from !== id ||
        row.ended_at !== null ||
        row.id === id ||
        row.id === this.id
      )
        throw new SessionError("服务端未确认项目内的新续聊会话");
      this.setConversation(row);
      this.inherited = row.messages;
      this.uncertain = false;
      return row;
    });
  }
  async send(
    text: string,
    onEvent?: (event: ChatStreamEvent) => void,
    onPrepared?: (notice: string) => void,
  ): Promise<SessionReply> {
    if (!text.trim() || text.length > 8000) throw new SessionError("消息不能为空或超过 8000 字符");
    return this.run(async () => {
      this.requireConfirmed();
      let files: Awaited<ReturnType<typeof prepareFileMessage>> = { attachments: [], notice: "" };
      const hasReferences = parseFileReferences(text).length > 0;
      let matched: SkillPreference | undefined;
      if (hasReferences || this.skills?.length) {
        const preparation = new AbortController();
        this.preparing = preparation;
        try {
          if (this.skills?.length)
            matched = await matchSkill(this.skills, text, preparation.signal);
          if (hasReferences)
            files = await prepareFileMessage(this.fileRoot, text, preparation.signal);
          if (preparation.signal.aborted) throw new FileReferenceError("cancelled");
          this.matched = matched;
          onPrepared?.(files.notice);
          if (preparation.signal.aborted) throw new FileReferenceError("cancelled");
        } catch (error) {
          this.preparing = undefined;
          if (preparation.signal.aborted) throw new FileReferenceError("cancelled");
          if (error instanceof FileReferenceError) throw error;
          throw new SessionError("技能匹配失败，消息未发送。请检查技能或用 /skills off 关闭。");
        }
      } else {
        this.matched = undefined;
        onPrepared?.("");
      }
      const extras: [(ProjectAttachment[] | undefined)?, SkillPreference?] = matched
        ? [files.attachments.length ? files.attachments : undefined, matched]
        : files.attachments.length
          ? [files.attachments]
          : [];
      // Legacy embedding adapters may expose JSON only; HTTP stream errors never fall back or replay.
      if (onEvent && this.api.openMessageStream && this.api.cancelMessageStream) {
        const turn: ActiveTurn = {
          controller: new AbortController(),
          requested: false,
          confirmed: false,
          sending: false,
          hasLocalContext: files.attachments.length > 0 || !!matched,
        };
        this.active = turn;
        this.preparing = undefined;
        let sending = false;
        try {
          const row = await this.ensureConversation();
          turn.controller.signal.throwIfAborted();
          sending = true;
          turn.sending = true;
          const response = await this.api.openMessageStream(
            this.projectId,
            row.id,
            text,
            turn.controller.signal,
            ...extras,
          );
          const result = await consumeChatStream(response, {
            conversationId: row.id,
            signal: turn.controller.signal,
            timeoutMs: 600_000,
            onEvent: (event) => {
              if (event.type === "start") {
                turn.generationId = event.generation_id;
                this.cancelTurn(turn);
              }
              onEvent(event);
            },
          });
          if (result.reply.message_id !== result.generationId)
            throw new ChatStreamReadError("INVALID_STREAM", { answer: result.reply.answer });
          return { ...result.reply, generation_status: result.status };
        } catch (error) {
          const savedFinish =
            error instanceof ChatStreamReadError &&
            error.progress.terminal?.type === "finish" &&
            error.progress.terminal.message_id === error.progress.generationId;
          const savedFailure =
            error instanceof ChatStreamReadError &&
            error.progress.terminal?.type === "error" &&
            error.progress.terminal.code === "GENERATION_FAILED";
          const saved = turn.confirmed || savedFinish || savedFailure;
          this.uncertain =
            sending &&
            !(saved || (error instanceof ApiError && error.status >= 400 && error.status < 500));
          if (!sending && turn.hasLocalContext && turn.controller.signal.aborted)
            throw new FileReferenceError("cancelled");
          if (error instanceof ChatStreamReadError) throw new SessionStreamError(error, saved);
          throw error;
        } finally {
          if (turn.timer) clearTimeout(turn.timer);
          this.active = undefined;
        }
      }
      try {
        const row = await this.ensureConversation();
        if (this.preparing?.signal.aborted) throw new FileReferenceError("cancelled");
        // No await between the last cancellation check and JSON dispatch.
        this.preparing = undefined;
        return ChatReplySchema.parse(
          await this.api.sendMessage(this.projectId, row.id, text, ...extras),
        );
      } catch (error) {
        if (this.preparing?.signal.aborted) throw new FileReferenceError("cancelled");
        throw error;
      } finally {
        this.preparing = undefined;
      }
    });
  }
  newConversation(): Promise<ChatConversation> {
    return this.run(async () => {
      await this.commit();
      this.setConversation(undefined);
      this.inherited = [];
      return this.ensureConversation();
    });
  }
  close(): Promise<void> {
    this.closing ??= (async () => {
      // Ctrl+C 也先等待发消息完成，避免 commit 与正在写入的消息竞态。
      await this.pending?.catch(() => {});
      if (this.uncertain && this.id)
        throw new SessionError(
          `上一轮保存未确认，不会自动重发或提交。退出后沿用原服务端地址和鉴权配置，在终端运行：\nmnemic resume ${this.id} --project ${this.projectId}`,
        );
      await this.commit();
      this.closed = true;
    })();
    return this.closing;
  }
}
