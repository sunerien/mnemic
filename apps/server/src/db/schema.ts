/**
 * Drizzle schema（#3 数据模型 V1）
 *
 * 全局约定（Issue #42 §11）：UUIDv7 主键（应用层 uuidv7 包生成，DB 层不设默认，
 * 以强制应用层纪律）；timestamptz；评分类 numeric(4,3)；project_id 贯穿业务表；
 * 枚举以 pg enum 实现。
 *
 * 两条 #3 落地时固定的设计决策（迁移注释同步）：
 * 1. RETRACT 后 Belief 的 status 落点 = 'retracted'（deleted=硬删除、expired=自然失效，语义均不符）。
 * 2. Observation.valid_time（证据声称的生效时点，单点）落为 BeliefVersion 区间：
 *    valid_from = valid_time，valid_to = null（开口）；被取代时由 Resolver 关闭 valid_to/recorded_to。
 *    边界：valid_time 可空（证据未声称生效时点），而 belief_versions.valid_from 非空——
 *    此时 valid_from 兜底为 Observation.recorded_at（系统首次获知之时），由 #16/#17 转换实现遵守。
 *
 * authority 映射（决策 4，创建即写入，非 Resolver 前现算）：
 * USER_CORRECTION=70 > USER_EXPLICIT=60 > PROJECT_FILE=50 > TOOL_OBSERVATION=40
 * > DOCUMENT=30 > WEB_CONTENT=20 > AGENT_INFERENCE=10（步进 10，预留插入位）。
 */
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const id = () => uuid("id").primaryKey();
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const score = (name: string) => numeric(name, { precision: 4, scale: 3 });

export const speakerEnum = pgEnum("speaker", ["user", "assistant", "tool"]);
export const generationStatusEnum = pgEnum("message_generation_status", [
  "complete",
  "interrupted",
  "failed",
]);
export const observationTypeEnum = pgEnum("observation_type", [
  "fact",
  "preference",
  "decision",
  "progress",
]);
export const assertionIntentEnum = pgEnum("assertion_intent", [
  "ASSERT",
  "UPDATE",
  "CORRECT",
  "RETRACT",
]);
export const sourceTypeEnum = pgEnum("source_type", [
  "USER_CORRECTION",
  "USER_EXPLICIT",
  "PROJECT_FILE",
  "TOOL_OBSERVATION",
  "DOCUMENT",
  "WEB_CONTENT",
  "AGENT_INFERENCE",
]);
export const timePrecisionEnum = pgEnum("time_precision", ["DAY", "WEEK", "MONTH", "FUZZY"]);
export const beliefStatusEnum = pgEnum("belief_status", [
  "active",
  "superseded",
  "expired",
  "deleted",
  "retracted",
]);
export const providerProtocolEnum = pgEnum("provider_protocol", ["openai-compatible", "anthropic"]);
export const pendingStatusEnum = pgEnum("pending_status", [
  "pending",
  "confirmed",
  "expired",
  "rejected",
  "promoted",
]);

/** 项目命名空间（能力 2.5） */
export const projects = pgTable("projects", {
  id: id(),
  name: text("name").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  meta: jsonb("meta"),
});

/** Evidence 层：原始会话，全量持久化（决策 1） */
export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    title: text("title"),
    startedAt: ts("started_at").notNull().defaultNow(),
    endedAt: ts("ended_at"),
    meta: jsonb("meta"),
  },
  (table) => [
    // 仅专用会话项目内唯一（#70）；SQL 字面量需与 CORRECTIONS_CONVERSATION_TITLE 同步。
    uniqueIndex("conversations_manual_corrections_project_key")
      .on(table.projectId)
      .where(sql`${table.title} = 'manual-corrections'`),
  ],
);

/** Evidence 层：消息是 Provenance 锚点（Observation.evidence_id → messages.id） */
export const messages = pgTable("messages", {
  id: id(),
  conversationId: uuid("conversation_id")
    .notNull()
    .references(() => conversations.id),
  speaker: speakerEnum("speaker").notNull(),
  rawText: text("raw_text").notNull(),
  msgTime: ts("msg_time").notNull(),
  /** #21 durable 路径：业务效果与任务 done 同事务提交后才非空。
   *  兼容旧进程内路径曾用它表示已认领，历史非空值不自动重置。 */
  extractedAt: ts("extracted_at"),
  /** 回答引用的记忆（#8 对话只读视图）：只存版本 UUID 或带判别字段的重放来源 ID（决策 8 引用不复制），
   *  内容读出时 join belief_versions/beliefs 现查；null = 无引用（用户消息/无记忆回答） */
  memories: jsonb("memories"),
  /** #33: null for legacy/user messages; partial text remains Evidence, never rewritten as a complete answer. */
  generationStatus: generationStatusEnum("generation_status"),
  /** #35: strict file Evidence metadata only; content stays solely in raw_text.
   * JSON parent is checked against the same physical conversation on every read. */
  attachment: jsonb("attachment"),
});

/**
 * Observation：结构化不可变事实事件。
 * 不可变约束 = 应用层无 update 路径 + 无 updated_at 列 + 集成测试断言。
 */
export const observations = pgTable("observations", {
  id: id(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id),
  type: observationTypeEnum("type").notNull(),
  subject: text("subject").notNull(),
  attribute: text("attribute").notNull(),
  value: jsonb("value").notNull(),
  assertionIntent: assertionIntentEnum("assertion_intent").notNull(),
  sourceType: sourceTypeEnum("source_type").notNull(),
  /** 由 source_type 映射的排序值（决策 4：创建即写入） */
  authority: smallint("authority").notNull(),
  reliability: score("reliability"),
  /** 证据声称的生效时点（单点）；落 BeliefVersion 时展开为区间 */
  validTime: ts("valid_time"),
  timePrecision: timePrecisionEnum("time_precision").notNull().default("DAY"),
  timeConfidence: score("time_confidence").notNull().default("1.000"),
  recordedAt: ts("recorded_at").notNull().defaultNow(),
  evidenceId: uuid("evidence_id")
    .notNull()
    .references(() => messages.id),
  importance: score("importance"),
  /** 提取评估值（≠ Belief 级 confidence） */
  confidence: score("confidence"),
  /** 实体数组，A1 #9 实体路数据来源 */
  entities: jsonb("entities"),
  /** #4 在提取候选上输出，#16 创建 Belief 时复制入行 */
  isProfile: boolean("is_profile").notNull().default(false),
});

/**
 * #11 Observation owner: immutable sources retired by a hard-deleted Belief.
 * Project scope follows the Observation FK. The former Belief must be removable.
 */
export const retiredObservations = pgTable("retired_observations", {
  observationId: uuid("observation_id")
    .primaryKey()
    .references(() => observations.id),
  beliefId: uuid("belief_id").notNull(),
});

/** Belief owner (#11). ID-only linkage outlives the source rows; #41 consumes profileDirty. */
export const beliefDeletions = pgTable("belief_deletions", {
  beliefId: uuid("belief_id").primaryKey(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id),
  profileDirty: boolean("profile_dirty").notNull(),
  deletedAt: ts("deleted_at").notNull().defaultNow(),
});

/** Profile owner (#41). Immutable section order and version references survive hard deletion. */
export const projectProfiles = pgTable(
  "project_profiles",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    revision: integer("revision").notNull(),
    compiledAt: ts("compiled_at")
      .notNull()
      .default(sql`clock_timestamp()`),
    stack: uuid("stack").array().notNull(),
    progress: uuid("progress").array().notNull(),
    issues: uuid("issues").array().notNull(),
    other: uuid("other").array().notNull(),
  },
  (p) => [
    uniqueIndex("project_profiles_revision_idx").on(p.projectId, p.revision),
    check("project_profiles_revision_check", sql`${p.revision}>0`),
  ],
);
export const retiredBeliefVersions = pgTable("retired_belief_versions", {
  versionId: uuid("version_id").primaryKey(),
  beliefId: uuid("belief_id")
    .notNull()
    .references(() => beliefDeletions.beliefId),
});

/** Belief：当前信念（project_id+subject+attribute 唯一逻辑实体） */
export const beliefs = pgTable(
  "beliefs",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    subject: text("subject").notNull(),
    attribute: text("attribute").notNull(),
    currentVersionId: uuid("current_version_id").references((): AnyPgColumn => beliefVersions.id),
    evidenceCount: integer("evidence_count").notNull().default(1),
    /** #10: latest corroborating Observation's recorded_at. Null until first strengthen. */
    lastConfirmedAt: ts("last_confirmed_at"),
    // 三字段分离（决策 6）：confidence 多可信 / salience 多值得召回 / importance 多重要
    confidence: score("confidence"),
    salience: score("salience"),
    importance: score("importance"),
    isProfile: boolean("is_profile").notNull().default(false),
    profileDirty: boolean("profile_dirty").notNull().default(false),
    status: beliefStatusEnum("status").notNull().default("active"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("beliefs_project_subject_attribute_key").on(
      table.projectId,
      table.subject,
      table.attribute,
    ),
    // 记忆中心列表（#8）：排序按 subject/attribute，当前值 join 走 current_version_id
    index("beliefs_subject_attribute_idx").on(table.subject, table.attribute),
    index("beliefs_current_version_id_idx").on(table.currentVersionId),
  ],
);

/**
 * BeliefVersion：完整双时态（决策 2），只追加。
 * 内容列（value/valid_from/supersedes_version_id/...）不物理修改；
 * 唯一允许的 UPDATE 是区间关闭（recorded_to/valid_to）——集成测试断言。
 */
export const beliefVersions = pgTable(
  "belief_versions",
  {
    id: id(),
    beliefId: uuid("belief_id")
      .notNull()
      .references(() => beliefs.id),
    value: jsonb("value").notNull(),
    /** 现实何时为真；null = 开口 */
    validFrom: ts("valid_from").notNull(),
    validTo: ts("valid_to"),
    /** 系统何时认为为真；null = 开口 */
    recordedFrom: ts("recorded_from").notNull(),
    recordedTo: ts("recorded_to"),
    supersedesVersionId: uuid("supersedes_version_id").references(
      (): AnyPgColumn => beliefVersions.id,
    ),
    sourceObservationId: uuid("source_observation_id").references(() => observations.id),
    /** 产生本版本的 Resolver 版本 */
    resolverVersion: text("resolver_version"),
    confidence: score("confidence"),
  },
  (table) => [
    // 版本详情 join 来源 observation（#8 记忆详情页）
    index("belief_versions_source_observation_id_idx").on(table.sourceObservationId),
  ],
);

/**
 * 向量索引（运行时 owner：retrieval 模块）。
 * 维度 1024 = Qwen3-Embedding-0.6B 默认；换维度走 REEMBED 迁移（#1 §11）。
 * HNSW 索引在迁移 SQL 中创建（drizzle-kit 不管理）。
 */
export const memoryEmbeddings = pgTable("memory_embeddings", {
  id: id(),
  beliefVersionId: uuid("belief_version_id")
    .notNull()
    .references(() => beliefVersions.id),
  embedding: vector("embedding", { dimensions: 1024 }).notNull(),
  model: text("model").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** 平台审计表（#3 迁移；#15 脱敏 / #34 审批 / #23/#25/#26 复用；meta 按写入方定 schema） */
export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    ts: ts("ts").notNull().defaultNow(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    target: text("target"),
    decision: text("decision"),
    meta: jsonb("meta"),
  },
  (t) => [index("audit_log_time_id_idx").on(t.ts, t.id)],
);

/**
 * 消解决策轨迹（#18 自带迁移；决策 11：更新链路与检索链路对等可观测）。
 * 只存引用与决策数据，不复制正文（值等正文一律经 FK 回查，negative test 断言无内容快照列）。
 * relation：四态之一；null = ignore/retract（具体动作见 policies.intent）。
 * model_snapshot：提取模型名称/版本快照（§11 实验锁定），落库时从 provider_configs 现查。
 */
export const resolutionTraces = pgTable("resolution_traces", {
  id: id(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id),
  beliefId: uuid("belief_id")
    .notNull()
    .references(() => beliefs.id),
  observationId: uuid("observation_id")
    .notNull()
    .references(() => observations.id),
  previousVersionId: uuid("previous_version_id").references(() => beliefVersions.id),
  resultVersionId: uuid("result_version_id").references(() => beliefVersions.id),
  relation: text("relation"),
  confidenceBefore: score("confidence_before"),
  confidenceAfter: score("confidence_after"),
  policies: jsonb("policies").notNull(),
  modelSnapshot: jsonb("model_snapshot"),
  /** Null means historical/unknown configuration, never synthesized from current defaults. */
  flagsSnapshot: jsonb("flags_snapshot"),
  resolverVersion: text("resolver_version").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/**
 * 检索轨迹（#6 自带迁移；决策 11：检索链路与更新链路对等可观测）。
 * candidates 只存 ID 与得分（belief_version_id/各路分/融合分/入选与原因），不存内容快照。
 * reinforce_enabled：读时强化实验钩子开关状态（#22 消融，默认关闭）随 trace 留痕。
 */
export const retrievalTraces = pgTable("retrieval_traces", {
  id: id(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id),
  queryText: text("query_text").notNull(),
  /** Effective UTC time parameter, kept verbatim for microsecond replay; null = off/unknown history. */
  queryValidAt: text("query_valid_at"),
  candidates: jsonb("candidates").notNull(),
  abstained: boolean("abstained").notNull(),
  reinforceEnabled: boolean("reinforce_enabled").notNull().default(false),
  flagsSnapshot: jsonb("flags_snapshot"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/**
 * Provider 配置（#14 自带迁移；ADR-005 配置单源）。
 * api_key_encrypted：AES-256-GCM 密文（v1:<iv>:<tag>:<ct>），任何读出方不得回传明文；
 * models：{chat?, extraction?, embedding?} 三槽位模型名，槽位切换不改调用方代码。
 */
export const providerConfigs = pgTable(
  "provider_configs",
  {
    id: id(),
    name: text("name").notNull().unique(),
    protocol: providerProtocolEnum("protocol").notNull(),
    baseUrl: text("base_url").notNull(),
    apiKeyEncrypted: text("api_key_encrypted").notNull(),
    /** Optional Score API capability; provider owner, not a fourth model slot. */
    rerankerConfig: jsonb("reranker_config")
      .notNull()
      .default(sql`'{"revision":0,"config":null}'::jsonb`),
    models: jsonb("models").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "provider_reranker_config_check",
      sql`
  case when jsonb_typeof(${t.rerankerConfig})='object' then coalesce(
    ${t.rerankerConfig} ?& array['revision','config']
    and (${t.rerankerConfig} - array['revision','config'])='{}'::jsonb
    and case when jsonb_typeof(${t.rerankerConfig}->'revision')='number'
      and ${t.rerankerConfig}->>'revision' ~ '^(0|[1-9][0-9]{0,15})$'
      then (${t.rerankerConfig}->>'revision')::numeric between 0 and 9007199254740991 else false end
    and case when ${t.rerankerConfig}->'config'='null'::jsonb then true
      when jsonb_typeof(${t.rerankerConfig}->'config')='object' then coalesce(
        (${t.rerankerConfig}->'config') ?& array['endpoint_path','timeout_ms']
        and ((${t.rerankerConfig}->'config') - array['endpoint_path','timeout_ms'])='{}'::jsonb
        and jsonb_typeof(${t.rerankerConfig}->'config'->'endpoint_path')='string'
        and char_length(${t.rerankerConfig}->'config'->>'endpoint_path')<=512
        and ${t.rerankerConfig}->'config'->>'endpoint_path' ~ '^/([A-Za-z0-9_-]+/)*score$'
        and case when jsonb_typeof(${t.rerankerConfig}->'config'->'timeout_ms')='number'
          and ${t.rerankerConfig}->'config'->>'timeout_ms' ~ '^[0-9]{1,5}$'
          then (${t.rerankerConfig}->'config'->>'timeout_ms')::numeric between 1 and 30000 else false end
      ,false) else false end
  ,false) else false end
`,
    ),
  ],
);

/**
 * PENDING 候选（#15 自带迁移）：Gate 判 PENDING 的候选落此表，重启不丢。
 * candidate = 候选快照（已脱敏，非派生物）；gate_scores 五因子；
 * 生命周期：pending → confirmed（人工）/ rejected（人工）/ expired（TTL）/ promoted（重估通过，#16 消费）。
 */
export const pendingCandidates = pgTable("pending_candidates", {
  id: id(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id),
  candidate: jsonb("candidate").notNull(),
  gateScores: jsonb("gate_scores").notNull(),
  status: pendingStatusEnum("status").notNull().default("pending"),
  ttlExpiresAt: ts("ttl_expires_at").notNull(),
  evidenceId: uuid("evidence_id")
    .notNull()
    .references(() => messages.id),
  createdAt: ts("created_at").notNull().defaultNow(),
  decidedAt: ts("decided_at"),
});

/** #36: one row per actual provider invocation (SDK or Score API) (including retries), never content snapshots.
 * Null tokens mean not reported; provider total is independent of input + output. */
export const modelUsage = pgTable(
  "model_usage",
  {
    id: id(),
    projectId: uuid("project_id").references(() => projects.id),
    conversationId: uuid("conversation_id").references(() => conversations.id),
    providerName: text("provider_name").notNull(),
    modelId: text("model_id").notNull(),
    slot: text("slot").notNull(),
    purpose: text("purpose").notNull(),
    status: text("status").notNull(),
    startedAt: ts("started_at").notNull(),
    durationMs: bigint("duration_ms", { mode: "number" }).notNull(),
    promptTokens: bigint("prompt_tokens", { mode: "number" }),
    completionTokens: bigint("completion_tokens", { mode: "number" }),
    totalTokens: bigint("total_tokens", { mode: "number" }),
    reasoningTokens: bigint("reasoning_tokens", { mode: "number" }),
    cachedInputTokens: bigint("cached_input_tokens", { mode: "number" }),
  },
  (t) => [
    index("model_usage_project_time_idx").on(t.projectId, t.startedAt, t.id),
    index("model_usage_conversation_time_idx").on(t.conversationId, t.startedAt, t.id),
    check(
      "model_usage_scope_check",
      sql`${t.conversationId} is null or ${t.projectId} is not null`,
    ),
    check("model_usage_slot_check", sql`${t.slot} in ('chat','extraction','embedding','reranker')`),
    check("model_usage_status_check", sql`${t.status} in ('success','error','aborted')`),
    check(
      "model_usage_counts_check",
      sql`${t.durationMs} >= 0 and ${t.promptTokens} >= 0 and ${t.completionTokens} >= 0 and ${t.totalTokens} >= 0 and ${t.reasoningTokens} >= 0 and ${t.cachedInputTokens} >= 0`,
    ),
  ],
);

export const memoryTaskTypeEnum = pgEnum("memory_task_type", [
  "EXTRACT",
  "REEMBED",
  "DECAY",
  "COMPILE_PROFILE",
]);
export const memoryTaskStatusEnum = pgEnum("memory_task_status", [
  "queued",
  "running",
  "done",
  "failed",
  "dead",
]);
/** #21 owner: tasks. Payload contains references only, never Evidence text, keys or raw exceptions.
 * failed = waiting for retry; terminal states are done/dead. Lease token fences stale workers. */
export const memoryTasks = pgTable(
  "memory_tasks",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    type: memoryTaskTypeEnum("type").notNull(),
    payload: jsonb("payload").$type<Record<string, string>>().notNull(),
    status: memoryTaskStatusEnum("status").notNull().default("queued"),
    idempotencyKey: text("idempotency_key").notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    backoffBaseMs: integer("backoff_base_ms").notNull().default(1000),
    backoffCapMs: integer("backoff_cap_ms").notNull().default(60000),
    runAt: ts("run_at").notNull().defaultNow(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: ts("lease_expires_at"),
    lastErrorCode: text("last_error_code"),
    finishedAt: ts("finished_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("memory_tasks_identity_key").on(t.projectId, t.type, t.idempotencyKey),
    index("memory_tasks_due_idx").on(t.status, t.runAt, t.id),
    index("memory_tasks_lease_idx").on(t.status, t.leaseExpiresAt, t.id),
    index("memory_tasks_project_status_idx").on(t.projectId, t.status, t.createdAt, t.id),
    check(
      "memory_tasks_attempts_check",
      sql`${t.maxAttempts} between 1 and 100 and ${t.attempts} between 0 and ${t.maxAttempts}`,
    ),
    check(
      "memory_tasks_backoff_check",
      sql`${t.backoffBaseMs} between 1 and ${t.backoffCapMs} and ${t.backoffCapMs} <= 86400000`,
    ),
    check("memory_tasks_key_check", sql`${t.idempotencyKey} ~ '^[A-Za-z0-9._:-]{1,200}$'`),
    check(
      "memory_tasks_lease_check",
      sql`(
    ${t.status} = 'running' and ${t.leaseToken} is not null and ${t.leaseExpiresAt} is not null and ${t.attempts} > 0
  ) or (${t.status} <> 'running' and ${t.leaseToken} is null and ${t.leaseExpiresAt} is null)`,
    ),
    check(
      "memory_tasks_terminal_check",
      sql`(${t.status} in ('done','dead')) = (${t.finishedAt} is not null)`,
    ),
    check(
      "memory_tasks_error_check",
      sql`${t.lastErrorCode} is null or ${t.lastErrorCode} in ('HANDLER_FAILED','TIMEOUT','LEASE_EXPIRED')`,
    ),
    check(
      "memory_tasks_payload_check",
      sql`jsonb_typeof(${t.payload}) = 'object' and (
    (${t.type} in ('DECAY','COMPILE_PROFILE') and ${t.payload} = '{}'::jsonb) or
    (${t.type} = 'EXTRACT' and ${t.payload} ? 'evidence_id' and ${t.payload} - 'evidence_id' = '{}'::jsonb and
      jsonb_typeof(${t.payload}->'evidence_id') = 'string' and ${t.payload}->>'evidence_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') or
    (${t.type} = 'REEMBED' and ${t.payload} ? 'belief_version_id' and ${t.payload} - 'belief_version_id' = '{}'::jsonb and
      jsonb_typeof(${t.payload}->'belief_version_id') = 'string' and ${t.payload}->>'belief_version_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  )`,
    ),
  ],
);

/** #22 owner: flags. One server-wide configuration, never arbitrary metadata/credentials. */
export const featureFlags = pgTable(
  "feature_flags",
  {
    id: id(),
    scope: text("scope").notNull().default("server"),
    schemaVersion: smallint("schema_version").notNull().default(1),
    revision: bigint("revision", { mode: "number" }).notNull().default(0),
    flags: jsonb("flags").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("feature_flags_scope_key").on(t.scope),
    check("feature_flags_scope_check", sql`${t.scope} = 'server'`),
    check("feature_flags_version_check", sql`${t.schemaVersion} = 1`),
    check(
      "feature_flags_revision_check",
      sql`${t.revision} >= 0 and ${t.revision} <= 9007199254740991`,
    ),
    check(
      "feature_flags_values_check",
      sql`jsonb_typeof(${t.flags}) = 'object'
    and ${t.flags} ?& array['retrieval_vector','retrieval_keyword','retrieval_entity','retrieval_time','memory_gate','decay','reranker','authority_resolution','read_time_resolution','read_time_reinforcement']
    and (${t.flags} - array['retrieval_vector','retrieval_keyword','retrieval_entity','retrieval_time','memory_gate','decay','reranker','authority_resolution','read_time_resolution','read_time_reinforcement']) = '{}'::jsonb
    and jsonb_typeof(${t.flags}->'retrieval_vector') = 'boolean'
    and jsonb_typeof(${t.flags}->'retrieval_keyword') = 'boolean'
    and jsonb_typeof(${t.flags}->'retrieval_entity') = 'boolean'
    and jsonb_typeof(${t.flags}->'retrieval_time') = 'boolean'
    and jsonb_typeof(${t.flags}->'memory_gate') = 'boolean'
    and jsonb_typeof(${t.flags}->'decay') = 'boolean'
    and jsonb_typeof(${t.flags}->'reranker') = 'boolean'
    and jsonb_typeof(${t.flags}->'authority_resolution') = 'boolean'
    and jsonb_typeof(${t.flags}->'read_time_resolution') = 'boolean'
    and jsonb_typeof(${t.flags}->'read_time_reinforcement') = 'boolean'`,
    ),
  ],
);

/** #23 owner: quota. Global UTC-day reservation counter, independent of optional usage telemetry. */
export const modelDailyQuota = pgTable(
  "model_daily_quota",
  {
    day: date("day", { mode: "string" }).primaryKey(),
    calls: bigint("calls", { mode: "number" }).notNull(),
  },
  (t) => [check("model_daily_quota_calls_check", sql`${t.calls} between 1 and 9007199254740991`)],
);
