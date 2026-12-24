# 写入操作与检索专用开关

Gate、PENDING 重试、ingest、Resolver、进程内提取和持久 EXTRACT 都显式声明
`operation: "memory_write"`。只有服务端代码能指定此范围。HTTP 请求和模型输出不能提供它。

写入接受 `decay`、`reranker` 和 `read_time_resolution` 的有效配置。
提取在调用模型前冻结完整快照，Gate、ingest 和 Resolver 沿用同一份快照。
消解轨迹保留原开关值和 revision，即使调用模型期间配置发生变化。
缺失配置记录或非法快照仍会在提取调用前报错。

## 写入期间的行为

- `decay` 不触发检索评分。只有来自新 Evidence 的有效佐证才会推进
  [确认时间](salience-confirmation.md)。重复投递、扩展和替换版本都不会重置该时间。
  存储的 salience 基准值保持不变。
- `reranker` 不触发精排 Provider 选择、Score 配额预留或精排用量记录。
- `read_time_resolution` 不触发历史回放。Gate、权威策略、脱敏和事务规则照常生效。

检索仍独立校验能力。管理 API 继续拒绝启用 `decay`。
精排与读时消解的启用条件见[开关配置](feature-flags.md)。

## 升级与回滚

正常默认配置无需调整。若内部实验库已保存 `decay=true`，升级后原先因这个开关
失败的写入可以继续，仍在重试的任务可能调用提取或嵌入模型并产生费用。
升级前检查队列和配额。已进入死信的任务不会自动重置。
降级前先关闭实验库中的 `decay`，等待在途写入结束，再切换到旧版本。
本次改动无需回滚数据库结构。
