# 显式安装启动检索绑定

正式启动器可从 MNEMIC_RETRIEVAL_BINDING_JSON 同时安装聊天和手动召回绑定。未配置或空字符串
保持原路径，空白字符串不等于关闭。接受现有 fusion + rerankerProvider 契约，以及可选的[显著性衰减](#salience-decay)、聊天和召回回放能力及 [Chat](#local-chat-tokenizer-budget) / [Recall](#local-recall-tokenizer-budget) 记忆预算，最多8192个UTF-8
字节；Key、端点、模型名、flagsSnapshot 和其他字段均不允许。Provider 密钥、模型及端点仍只
存服务端数据库。启动配置可引用现有 Provider、模型 ID 和本地分词器文件。

```sh
export MNEMIC_RETRIEVAL_BINDING_JSON='{"fusion":{"mode":"rrf","threshold":0.001},"rerankerProvider":{}}'
```

示例阈值是显式实验参数，不是校准结果或生产推荐；亦支持现有 weighted 配方。非空配置必须
有 DATABASE_URL 和有效主密钥；绑定和密钥在连接数据库/监听端口前验证。非法 JSON/字段/大小
以固定错误拒绝且不回显输入。配置经复制冻结，不因运行中修改环境而改变；修改需重启。
默认值没有改变。安装绑定不会更新持久 flags、更改 revision 或开启 reranker；之后仍需用
当前 revision 显式调用已有管理 API。若数据库已经保存 true，新实例会沿用该配置。

Compose 显式转发此可选变量（默认空）；.env.example 和 deploy/.env.example 仅给注释示例，
没有自动开启。遵守[单进程及部署约束](reranker-management-capability.md)：安装绑定不是集群
readiness，不能用这个选项证明共享数据库的其他进程已就绪。管理更新不探测 Provider；实际
查询可能计费，配额和失败处理沿用既有规则，关闭不证明已发调用停止计费。

解析/安装绑定不发模型请求；已有持久 worker 启动后仍可能处理待执行任务，不应把启动服务
理解成零计费操作。测试只使用假配置、私有随机数据库、本地 Score 和离线模型，没有重启用户
服务或调用付费模型。验证覆盖非法配置子进程、解析边界及组装后的真实 HTTP，不代表真实
供应商兼容性或质量指标验收。#9/#22 保持打开，默认开启和完整消融仍未完成。

## Salience decay

To install the same policy on chat and manual recall, include `salienceDecay` in
`MNEMIC_RETRIEVAL_BINDING_JSON`. This example uses illustrative values.

```json
{
  "fusion": { "mode": "rrf", "threshold": 0.001 },
  "rerankerProvider": {},
  "salienceDecay": {
    "halfLifeDays": { "decision": 28, "preference": 14, "progress": 7 },
    "weight": 0.5
  }
}
```

Half-lives must be positive safe integers in strictly descending order from
decision to preference to progress. Facts keep their baseline. Weight must
be greater than zero and at most one. The server captures a fresh UTC `asOf`
for each retrieval. Supplying it in the profile fails startup validation.

Install the policy on every serving instance before enabling `decay`.
Leave `MNEMIC_READ_REINFORCE` unset or set it to `0`. Read the current flags
and revision with `GET /v1/config/flags`, then [replace the full set](feature-flags.md)
with `decay: true` and `read_time_reinforcement: false` using that revision.
No reranker or replay flag is required. Installing the profile alone already
selects the configured fusion algorithm. Compare [decay on and off](runtime-salience.md)
with the same profile to isolate its effect.

## Explicit replay capabilities

Set `chatReadTimeResolution` and `recallReadTimeResolution` independently in the same JSON
profile. Each property accepts literal `true` when present. This example installs recall replay
while leaving chat on its base binding.

```json
{
  "fusion": { "mode": "rrf", "threshold": 0.001 },
  "rerankerProvider": {},
  "recallReadTimeResolution": true
}
```

Startup validates the 8192-byte limit, allowed fields and database/master-key prerequisites
before connecting or listening. It installs frozen bindings. Compose forwards the same variable.

Each request still needs the persisted `read_time_resolution` flag enabled to run replay.
To enable this flag through the management API, set both replay options on every serving
instance, then follow the [read-time resolution configuration steps](feature-flags.md#read-time-resolution).
The instance handling the update checks its own bindings.
Chat without its capability can degrade to no memory, and recall without its capability can
fail when the shared flag is on. Write paths record the flag in their snapshot without replaying.

Upgrade strict clients before enabling recall replay. Keep replay-aware readers for existing
source references.

## Local Chat tokenizer budget

Add `chatMemoryBudget` to the retrieval profile to enforce a token limit on the memory
block injected into Chat. Use local assets that match the configured Chat model.
The adapter uses [Hugging Face Tokenizers.js](https://github.com/huggingface/tokenizers.js)
for synchronous tokenization. Check parity with the serving model's tokenizer before
using other tokenizer formats or relying on the count in an experiment.

```json
{
  "fusion": { "mode": "rrf", "threshold": 0.001 },
  "rerankerProvider": {},
  "chatMemoryBudget": {
    "maxTokens": 512,
    "providerId": "01920000-0000-7000-8000-00000000000a",
    "modelId": "your-configured-chat-model",
    "tokenizerFile": "/tokenizers/tokenizer.json",
    "tokenizerConfigFile": "/tokenizers/tokenizer_config.json"
  }
}
```

Supply UTF-8 JSON objects as readable regular files at absolute paths. The tokenizer file
limit is 32 MiB and the tokenizer config limit is 1 MiB. With Docker Compose, mount the
files read-only into the `server` service through a Compose override and use container
paths in the profile. Startup reads the assets once and rejects invalid configuration
before database connection. It performs no download.

The UUID and exact model ID pin the budget to the selected Chat slot. If the selected
identity changes, Chat skips retrieval until the budget pin and assets match the new
model. The count covers the rendered memory block without sequence framing. To roll
back the budget, remove `chatMemoryBudget` from the profile and restart.

## Local Recall tokenizer budget

Add `recallMemoryBudget` to apply the same local tokenizer loader to manual Recall.
Choose files that match the downstream model that will consume the returned context.
The API serves that context directly, so this option is independent of the Chat slot
and can be used alongside `chatMemoryBudget` with a separate limit and assets.

```json
{
  "fusion": { "mode": "rrf", "threshold": 0.001 },
  "rerankerProvider": {},
  "recallMemoryBudget": {
    "maxTokens": 512,
    "tokenizerFile": "/tokenizers/tokenizer.json",
    "tokenizerConfigFile": "/tokenizers/tokenizer_config.json"
  }
}
```

The same local file limits and read-only mount guidance apply. Ordinary Recall returns
the candidates that fit and labels budget exclusions `token_budget` in the public trace.
When read-time replay is active, the budget trims `read_time_context` and the root
candidates and scores still describe the retrieval anchors. Upgrade strict Recall clients
before enabling this option. To roll back, remove `recallMemoryBudget` and restart.

## Rollback

Before removing the profile or rolling back to a version that lacks these bindings, disable
any enabled persisted `decay`, `reranker` and `read_time_resolution` flags. Use the flags management API
with the current revision to disable the flags. Drain in-flight requests
before removing the variable or switching versions. Apply the same order when removing a single
capability, disabling its corresponding flag before draining and removing it.

Parser tests cover independent options and prerequisites. A subprocess verifies malformed
configuration is rejected before database access. Startup-resolved bindings are exercised
through the real recall route with isolated PostgreSQL and offline model fixtures.
