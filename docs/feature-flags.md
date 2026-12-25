# 特性开关（#22，拆分 1/3 + 2/3 + 3/3）

已交付严格配置、持久化和审计。向量、关键词、实体、有效时间过滤、Gate 评分、数值权威裁决和读时强化均已接入。
retrieval_traces / resolution_traces 新记录保存实际使用的配置快照。
已提供鉴权配置 HTTP API；尚无 CLI/Web 管理界面。内部仓储不是权限边界。
衰减、精排和读时消解还要求对应的检索绑定。时间过滤见[运行时语义与升级顺序](runtime-time-filter.md)。

## 作用域与契约

沿用 #42 的服务端全局配置作用域，不做按用户灰度。`feature_flags` 的 owner 是 flags；
UUIDv7 主键、唯一 scope='server' 保证最多一行。迁移 0013 插入初始配置，重放 SQL 不重置已修改的值。
没有新环境变量、依赖或 provider 配置，也不在读取失败时自动补默认值。

共享单源是 `@mnemic/shared/flags`，严格拒绝未知字段、缺失键和字符串/数字形式的布尔值。

| 开关                    | v1 默认 | 业务归属            |
| ----------------------- | ------- | ------------------- |
| retrieval_vector        | true    | #6/#9 向量路        |
| retrieval_keyword       | true    | #6/#9 关键词路      |
| retrieval_entity        | false   | #9 实体匹配         |
| retrieval_time          | false   | #9 时间过滤         |
| memory_gate             | true    | #15 准入判定        |
| decay                   | false   | #10 检索时衰减      |
| reranker                | false   | #9 重排             |
| authority_resolution    | true    | #5 权威消解         |
| read_time_resolution    | false   | #9/#12 读时消解变体 |
| read_time_reinforcement | false   | #6/#12 读时强化实验 |

默认值描述未额外配置实验环境时的基线。未来模块的开关默认关闭不代表模块已经实现；
兼容旧 reinforce env/options 的具体优先级见下文。
十个布尔量互不绑定，契约可表达全部 1024 个组合；表达配置不等于已经执行相应消融。
关闭 Gate 仅绕过评分/准入判定，不能绕过 Secret 脱敏与其审计；value/subject/attribute 和 entities 标签均脱敏。
旁路结果是 WRITE、scores=null，不伪造评分或创建 PENDING。既有 PENDING 的显式 retry 同样可旁路评分，
只标 promoted，正式写入仍由其消费方负责；本轮没有新增自动调度器。

```ts
// 完整快照，可序列化；schema_version 是契约版本，revision 是配置修订号。
{ schema_version: 1, revision: 0, flags: { /* 上表全部十项布尔值 */ } }
// 内部更新输入：完整替换，不做含糊的部分覆盖。
{ expected_revision: 0, flags: { /* 上表全部十项布尔值 */ } }
```

revision 为 0 到 Number.MAX_SAFE_INTEGER 的整数，PG bigint CHECK 同样限制该范围，
避免 JavaScript 精度损失。快照及其 flags 都是冻结的独立副本；调用方在 await 期间修改输入不改变待提交操作。
未知契约版本、不完整数据库行或缺失单例会拒绝读取，不能把损坏配置当成有效默认值。

## 内部仓储与审计

- `readFeatureFlags(db)` 返回冻结快照，不写库、不产生审计。
- `updateFeatureFlags(db, {expected_revision, flags})` 先同步校验并复制输入，再在事务中锁住单例。
  revision 不一致返回 `{kind:'conflict', snapshot}`，不会覆盖新配置或写审计。
  值完全相同返回 `unchanged`，不增加 revision、不伪造修改记录。
- 实际修改增加 revision 并更新 updated_at，返回 `updated`。若 revision 已耗尽则拒绝修改。
- 同事务写入 audit_log：actor='server'、action='flags.update'、target='server'、decision='updated'，
  meta 只有 schema_version、previous_revision、revision 以及完整 before/after 布尔映射。
  actor 表示当前应用写入方，不声称识别具体操作人员；管理 API 先经过既有全局 Bearer 鉴权。
  审计写入失败或外层事务回滚，配置与审计一起回滚；无重试、静默降级或原始异常日志旁路。

PG CHECK 同时限制单例 scope、契约版本、安全 revision、十个键齐全且无扩展字段、每项为布尔值。
SQL 迁移是冻结历史，初始种子与共享默认值的完整一致性由集成测试验证，不依赖维护者手工记住。

## 配置管理 API（3/3）

正式服务的全局 Bearer onRequest 在解析请求体或访问 DB 前鉴权。这是服务端全局操作者权限，
不是项目级设置、按用户灰度或新的角色系统。持有现有 Token 的操作者可以关闭 Gate/权威裁决等实验项。
GET/PUT 及其业务错误均返回 Cache-Control: no-store；不从 query/body 接收 Token、actor 或任意元数据。

| 请求                 | 输入/结果                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| GET /v1/config/flags | 返回持久化的完整 schema_version/revision/flags 快照，无业务副作用、无模型调用                  |
| PUT /v1/config/flags | JSON 完整替换 `{expected_revision, flags}`；成功返回 `{kind:'updated'或'unchanged', snapshot}` |

GET 返回持久配置，**不应用 env 或内部 reinforce 覆盖**；具体操作实际采用什么仍以其 trace 快照为准。
默认实例中三项未支持字段任一为 true，PUT 返回400，errors 指向 `flags.<字段>`，不访问配置仓储或写审计。
若受信内部代码/SQL 已写入未支持配置，GET 仍可读取；用当前 revision 和这些字段为 false 的完整 flags 修复。

```sh
mnemic_base_url=http://127.0.0.1:3000
curl -H "Authorization: Bearer $MNEMIC_AUTH_TOKEN" \
  "$mnemic_base_url/v1/config/flags"

# 把 expected_revision 的示例 0 换成刚才 GET 得到的 revision。
# 例：仅停用查询向量路，保留关键词路；索引任务不随之停止。
curl --request PUT "$mnemic_base_url/v1/config/flags" \
  -H "Authorization: Bearer $MNEMIC_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{
    "expected_revision": 0,
    "flags": {
      "retrieval_vector": false,
      "retrieval_keyword": true,
      "retrieval_entity": false,
      "retrieval_time": false,
      "memory_gate": true,
      "decay": false,
      "reranker": false,
      "authority_resolution": true,
      "read_time_resolution": false,
      "read_time_reinforcement": false
    }
  }'
```

- 401：Token 缺失/错误，且先于 JSON 解析和 DB 访问；已有可信 CORS 源的 PUT 预检可204，但业务 PUT 仍需 Token。
- 400：字段缺失、类型错误、额外字段/query 或启用未支持字段，problem+json 携带结构化 errors。
- 409：revision 已变化或耗尽，错误码 CONFLICT。冲突时重新 GET、人工核对改动再提交，不自动覆盖/重放。
- 415：PUT 不使用 application/json；审计/DB 故障则安全500，不回显 SQL/凭据，且配置修改回滚。

并发同 expected_revision 仅一份提交成功；无变化不增加 revision，也不伪造修改审计。
恢复旧配置同样要先 GET 新 revision，再 PUT 旧 flags，不能倒退 revision 或靠重放迁移重置数据。
该 API 不触发模型探测、不重启服务，也不重放已进死信的任务。配置在下一个操作的冻结点生效，不改变已开始的操作。

## 运行时冻结边界与优先级

`captureFeatureFlags(db, options)` 是受信内部入口，拒绝非法/可空伪造快照，并复制冻结其值。
HTTP 或模型输出不能设置 flagsSnapshot；现有输入契约仍拒绝额外开关参数。

- 检索在查询嵌入前读取一次。向量关闭时不调用查询嵌入，关键词关闭时该 CTE 为空；两路全关会拒答并留 trace。
  写入侧的派生向量索引不随检索路开关停止，便于重新开启后召回。
- 旧进程内写回与持久 EXTRACT 均在每条物理 Evidence 的提取模型调用前冻结一次，随后所有候选、
  Gate、ingest、Resolver 共用；模型等待期间全局配置改变，不改本次决策或 trace。
  不同任务尝试可读到新 revision，不承诺跨重试固定整场实验；#12 仍需锁定实验配置。
- 直接 processCandidate/ingestCandidate/resolveObservation 各自在入口冻结一次，或沿用受信上游传下来的快照。
  关闭数值权威裁决只跳过 higher/lower 的胜负分支，仍执行 Intent/Temporal/Conflict；
  原始 source_type/authority/reliability 不改写，诊断中的原始权威比较信息仍保留。
  ASSERT 冲突及非用户 RETRACT 的 Intent 拦截不因权威开关关闭而放行。
- 强化的有效优先级：已冻结的 flagsSnapshot > 显式 reinforce 参数 > 已设置的旧 MNEMIC_READ_REINFORCE > 持久配置。
  为兼容旧语义，环境变量只有字符串 '1' 表示开启，其他已设置值表示关闭；未设置才读配置。
  该覆盖在读取配置前捕获，最终布尔值会写回本次完整快照及 reinforce_enabled。
  revision 标识基础持久配置修订，flags 则是包含受信覆盖的实际生效值，不能只靠 revision 复现实验。
- 手动 recall 固定 reinforce:false；即使全局开启也不强化。响应的 trace.flags_snapshot 提供实际快照，
  shared schema 拒绝与该只读约定矛盾的快照。消解历史 API 以 camelCase flagsSnapshot 返回，兼容旧服务器字段缺失。

Chat 与 Recall 均安装[衰减参数](startup-retrieval-binding.md#salience-decay)、提交的 `read_time_reinforcement=false`
且环境未设置 `MNEMIC_READ_REINFORCE=1` 时，管理 API 允许启用 `decay`。开关仅控制[检索评分](runtime-salience.md)，
不重写存储的强度。开关是全局的，能力检查只针对处理 PUT 的进程。共享同一数据库的实例应先统一配置。
管理 API 允许同时安装受信 Chat 和 Recall 检索绑定的实例启用 `reranker`。
两项绑定都具备回放能力、持久化读时强化关闭且未设置 `MNEMIC_READ_REINFORCE=1` 时，管理 API 也允许启用
[`read_time_resolution`](#read-time-resolution)。检索入口检查本次操作所需的能力，缺少对应能力时拒绝执行已启用的行为。
声明 `memory_write` 的写入在快照中保留上述三个检索开关，均不执行对应的检索逻辑。见[写入行为与升级影响](write-feature-flag-scope.md)。
聊天仍沿用既有“检索失败→无记忆回答”降级：可能继续调用聊天模型、保存聊天消息，这不是整个聊天请求的计费关闭开关。
缺失或损坏的配置仍会阻止提取，可能让任务退避并最终进入死信。修正配置不会自动重置已有死信。

## trace 快照与历史

迁移 0014 只增加两个可空 flags_snapshot jsonb 列，无默认值、无历史回填；null 表示未知，不能当作当前默认。
新检索（含拒答）保存完整快照；新消解的普通/ignore/retract 分支均沿用该次操作快照。
created 不是消解，SKIP/PENDING 也不强行制造 resolution trace。显式自定义 no-op writer 仍可不落库。
DbResolutionTraceWriter 不重新查配置；旧内部调用若未提供快照则保留 null，避免把后来配置套到旧决策上。
Resolver 新增受控 authority-off 分支，算法版本升为 0.2.0。
快照只含 schema_version、revision 和十个布尔值，不含正文、凭据或模型输出。

## 验证与回滚

1/3 覆盖配置严格性、1024 组合、CAS/事务审计/迁移重放。2/3 用离线模型和真实 PG 验证路线停用的
零查询嵌入调用、关键词排除、强化与 trace 一致性、Gate 旁路保留脱敏、权威裁决旁路且 Intent 仍有效，
以及模型调用中改变全局配置时旧写回/持久 worker/检索都使用已冻结值。
历史列保持 null，新增列 SQL 可重复执行；没有调用付费模型或重启用户服务。
回滚应用代码可保留新增列，不能通过默认回填或清空配置来伪造历史。
使用 [eval:ablation-plan](memory-benchmark.md#plan-a-ten-switch-ablation) 为百题基准和 Memory Survival 分别生成实验配置。
每套计划各有两个对照组和十个单开关变体。默认排序下比较四路检索、Gate、权威裁决和强化，
RRF 排序下分别比较衰减、精排和读时消解。两组共享相同的对照开关，不要求所有开关能同时开启。
小样本集成测试核对实际快照和报告覆盖范围。完整数据集的质量、成本和阈值验收由 #12 跟踪。

3/3 测试额外覆盖鉴权/无效输入先于 DB、无绑定时三项受限开关的拒绝及已实现时间过滤的启用、GET 诊断与修复、HTTP 并发 CAS、
审计失败回滚、no-op/409/耗尽、PUT 预检与实际鉴权、500 日志不含原始异常；
真实 TCP HTTP GET→PUT→recall 的响应/trace 闭环使用两路关闭和禁止模型调用的替身。

实体检索的查询标签策略、普通/实验融合评分及回滚要求见 [运行时实体召回](runtime-entity-recall.md)。默认仍关闭；开关开启已产生实际召回，不代表 NER/实体图或质量指标验收。

受信内部检索现在可持有显式精排绑定并提供本次快照，见 [运行时精排](runtime-reranker.md)。
默认实例仍拒绝管理 API 启用 reranker。后续[管理能力门控](reranker-management-capability.md)只为同时安装两项绑定的库实例放行，不改变默认值。

## Read-time resolution

Install replay capability on both the chat and manual recall bindings before enabling
`read_time_resolution`. For official startup, set both `chatReadTimeResolution` and
`recallReadTimeResolution` to `true` in the [retrieval profile](startup-retrieval-binding.md).
Apply the same configuration to every server sharing the database. The API can check
the instance handling the request.

Read the current snapshot via `GET /v1/config/flags`. Submit the full flags object and its
current revision via `PUT /v1/config/flags`, with `read_time_resolution: true` and
`read_time_reinforcement: false`. If the server environment sets `MNEMIC_READ_REINFORCE=1`,
remove that override from every serving instance first. Missing replay capabilities or
incompatible reinforcement return a field-level 400 before any database access. Successful
updates use the existing revision check and transactional audit.

Turn the flag off via the same API before draining requests and removing either capability.
Instances without replay bindings can disable the flag. With replay off, chat can use the
existing reinforcement path and manual recall continues to suppress reinforcement.
