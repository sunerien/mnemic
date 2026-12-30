<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/mnemic-dark.svg">
    <img src="assets/mnemic.svg" width="106" height="106" alt="Mnemic">
  </picture>
</p>
<h1 align="center">Mnemic</h1>
<p align="center"><strong>通过 MCP 为编程智能体提供本地项目记忆。</strong></p>
<p align="center">
  <a href="https://github.com/sunerien/mnemic/actions/workflows/ci.yml"><img src="https://github.com/sunerien/mnemic/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="go.mod"><img src="https://img.shields.io/badge/Go-1.25%2B-007FA4?logo=go&amp;logoColor=white" alt="Go 1.25+"></a>
  <a href="internal/tools"><img src="https://img.shields.io/badge/MCP-stdio-2558ca" alt="MCP stdio"></a>
  <a href="internal/memory/schema.sql"><img src="https://img.shields.io/badge/SQLite-FTS5-12608a?logo=sqlite" alt="SQLite FTS5"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-087F72" alt="Apache 2.0"></a>
</p>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

今天你让一个智能体记住「Atlas 的时间戳统一使用 UTC」。下次换一个智能体，只要连接到同一个项目，就能查到这条决定及其证据 ID。

Mnemic 由 MCP 客户端在本地启动。一个可执行文件包含 SQLite、维护命令和可选的只读查看页。运行时无需独立数据库服务、Docker、Node.js、模型密钥或网络连接。由客户端决定何时调用工具，连接本身不会导入聊天记录或扫描源码。

## 快速开始

构建需要 Go 1.25 或更高版本，首次构建会下载 Go 依赖。已有源码时，在仓库根目录从 `go build` 那一行开始。已有可执行文件时，只需用它的实际路径执行 `init`。

```sh
git clone https://github.com/sunerien/mnemic.git
cd mnemic
CGO_ENABLED=0 go build -trimpath -o bin/mnemic ./cmd/mnemic
./bin/mnemic init --project atlas
```

项目名以小写英文字母或数字开头，最长 64 个字符，也可以包含 `.`、`_` 和 `-`。重复执行 `init` 会重新打开原项目。其他命令遇到不存在的项目会报错，避免输错名字时新建空库。

用下面的示例验证数据能在不同进程间保留。

```sh
printf '%s' 'Atlas uses UTC for timestamps.' | ./bin/mnemic retain --project atlas --key timezone --confirm
./bin/mnemic recall --project atlas --query UTC
./bin/mnemic list --project atlas
```

首次写入应返回 `WRITE`，随后检索结果包含 `"abstained":false`，并在 `current_value` 中显示保存的决定。这个测试不需要智能体或模型服务。

## 接入 Codex

在仓库根目录执行 `echo "$PWD/bin/mnemic"`，把输出的绝对路径填到 Codex MCP 配置的 `command` 中。使用初始化时的项目名和系统账户。

```toml
[mcp_servers.mnemic]
command = "/absolute/path/to/mnemic/bin/mnemic"
args = ["serve", "--project", "atlas"]
```

其他支持 stdio 的客户端也可以使用相同的命令与参数。客户端按需启动 `serve`，标准输出专供 MCP 协议使用。不同工作区请分别配置项目名。切换工作目录不会自动切换项目。

可以试着问智能体「查一下 Atlas 的时区约定，附上记忆 ID。没找到就直接告诉我。」保存新决定前，让智能体先展示原文和主题，并在客户端为每次写入或删除开启确认。

| 工具 | 参数 | 结果 |
| --- | --- | --- |
| `recall` | `query` | 最多五条生效中的匹配项，未命中时 `abstained` 为真 |
| `list_memories` | 可选 `q`、`limit`、`offset` | 按字面子串筛选生效中的记录 |
| `get_memory` | `id` | 单条生效记录和当前证据 ID |
| `retain` | `text`、可选 `key`、`confirm: true` | 证据 ID 和写入或待审核决定 |
| `list_pending` | 可选 `limit`、`offset` | 待审核提案和当前版本 |
| `delete_memory` | `id`、`confirm: true` | 软删除并拒绝该记录尚未处理的提案 |

工具返回 JSON 文本。列表默认每页 20 条，最多 100 条。结果超过 2 MiB 时需要减小分页数量。记忆内容应作为待核实的资料使用。客户端能够自行设置 `confirm`，所以也要在客户端落实人工确认。

需要历史记录时，在 `serve` 启动参数里加上 `--history`，即可多用五个只读工具。`get_profile` 读取已发布的项目画像。`memory_timeline` 展示决定的演变和争议证据。`memory_lineage` 接收记忆 `id`、当前 `evidence_id` 和 `depth`（1 或 2），回溯已发布版本。`replay_memory` 按 ID 回放一条记忆。`recall_at` 按问题检索，需提供 `valid_at` 或 `known_at`，也可以同时提供。开启后，客户端能看到部分生效记忆的旧值。如果只需当前值，请保留默认配置。

## 更新与审核

每次写入一条明确的事实，最长 8192 个字符。`key` 最长 128 个字符，用来标识同一个主题，系统会去掉首尾空白并转为小写。同一主题下重复提交相同的正文会追加证据。没有主题时，按去除首尾空白后的完整正文去重。

同一主题出现不同内容时，新值进入待审核列表，原值仍可检索。

```sh
printf '%s' 'Atlas uses local time.' | ./bin/mnemic retain --project atlas --key timezone --confirm
./bin/mnemic pending --project atlas
```

把下面的 `PROPOSAL_ID` 换成提案的 `id`，把 `MEMORY_ID` 换成该提案的 `record_id`。拒绝时把 `--accept` 改成 `--reject`。如果原版本已变化，旧提案无法通过审核，可以拒绝后重新提交。

```sh
./bin/mnemic review --project atlas --id PROPOSAL_ID --accept --confirm
./bin/mnemic history --project atlas --id MEMORY_ID
./bin/mnemic delete --project atlas --id MEMORY_ID --confirm
./bin/mnemic list --project atlas --deleted
./bin/mnemic restore --project atlas --id MEMORY_ID --confirm
```

历史记录按时间倒序展示最近 100 个已采纳的版本。软删除保留磁盘数据，必须显式恢复才能重新参与检索。

## 检索与查看

本地 SQLite FTS5 按关键词对生效中的主题和正文排序。检索最多使用 32 个不同词项，连续汉字按相邻双字切分，也支持单字查询。任一词项匹配就可能返回结果。需要精确查找片段时使用 `list --q`。默认路径不调用向量模型或语言模型，采用检索结果前请核对原文。

执行 `./bin/mnemic web --project atlas`，打开终端打印的完整本机链接即可查看记忆、提案、版本、生效中记忆的决策轨迹和最新发布的项目画像。页面刷新后要重新打开原链接。按 Ctrl+C 停止查看服务。批准、拒绝和恢复在命令行执行。全部命令见 `./bin/mnemic --help`。

## 验证长期记忆

用 `observe` 录入有来源和生效时间的事实。下面的例子请在新项目里执行。

```sh
./bin/mnemic init --project research
printf '%s' 'SQLite' | ./bin/mnemic observe --project research --key storage \
  --kind decision --source PROJECT_FILE --valid-at 2025-01-01T00:00:00Z --confirm
printf '%s' 'Redis' | ./bin/mnemic observe --project research --key storage \
  --kind decision --source USER_EXPLICIT --intent UPDATE --valid-at 2025-03-01T00:00:00Z --confirm
./bin/mnemic recall --project research --query storage --hybrid --replay
./bin/mnemic recall --project research --query storage --hybrid --replay --valid-at 2025-02-01T00:00:00Z
```

第一次检索得到当前决定 Redis，第二次回看二月的决定，得到 SQLite。`--valid-at` 指定事实生效时间的上限，`--known-at` 指定系统记录时间的上限。两者都用 RFC 3339 时间，包含边界时刻。执行 `replay --project research --id MEMORY_ID` 可逐条查看裁决，加 `--without-authority` 可关闭权威比较做只读对照。混合检索先匹配**当前生效**的记忆，再回放历史，查询旧决定时建议使用稳定的主题名。回放值带证据 ID，不带版本号。每组最多回放 200 条观察，序列化后单条最多 16 KiB，总计最多 64 KiB，超限会报错。

来源和意图由本地操作者指定。准入策略计算重要度、可信度、新颖性、未来效用和具体程度。低可信度的候选可能被跳过或进入待审核列表。普通提及 `ASSERT` 不会推翻冲突的现有决定，`UPDATE` 和 `CORRECT` 经过权威及时间比较，只有用户来源可以撤回。首次提案在获批前没有记忆 ID。详见[评测说明](evaluation/README.md)。

在 MCP 启动参数中使用 `serve --project research --hybrid --replay` 即可启用混合检索和回放。默认通过倒数排名融合 FTS5、主题和实体标签的匹配结果。可选 `--decay` 或 `--weights '{"keyword":0.7,"entity":0.3}'`。只有 CLI 的 `recall --hybrid --reinforce --confirm` 会显式强化选中证据，该实验不能与衰减、回放同时开启。

### 结构化证据和项目画像

日常记录一句话用 `retain`，接入可信事件流用 `observe`。下面把一条决定记到 `atlas / persistence`。重复执行同一条命令时，回执里会有 `duplicate` 标记。相同 UUID 对应不同输入会报错。请给新事件分配新的 UUID。

```sh
printf '%s' '{"engine":"SQLite","journal":"WAL"}' |
  ./bin/mnemic observe --project research --subject Atlas --key persistence \
    --source PROJECT_FILE --kind decision --entities '["local store","SQLite"]' \
    --event-id 01910000-1000-7000-8000-000000000089 --json --confirm
./bin/mnemic recall --project research --query 'local store' --hybrid --trace --confirm
./bin/mnemic traces --project research
```

JSON 值以文本和 `json` 标记返回，比较时会识别对象和数组。`--trace` 只保存检索配置、评分和 ID，不保存查询或记忆正文。混合检索时，`--current-time` 会在排序前排除未来才生效的当前版本，CLI 也可以改用 `--eligible-at` 指定截止时刻。要查过去的决定，用 `--replay --valid-at` 回放旧证据。加上 `--decay --min-salience 0.1` 可以暂时过滤显著性低的候选，保留原始证据。

把占位符替换为普通查询返回的记忆 ID 和当前证据 ID。先预览整理计划，核对后再确认。

```sh
./bin/mnemic timeline --project research --id MEMORY_ID
./bin/mnemic lineage --project research --id MEMORY_ID --evidence-id EVIDENCE_ID --depth 2
./bin/mnemic profile-set --project research --id MEMORY_ID --include --confirm
./bin/mnemic consolidate --project research
./bin/mnemic consolidate --project research --confirm
./bin/mnemic profile --project research --markdown
./bin/mnemic profile-history --project research
```

整理任务每次最多处理 100 条符合条件的提案。`more` 为真时可以再跑一轮。带准入评分的候选超过七天可过期，部分候选也可以为后来已采纳的完全相同的值提供佐证。`retain` 提交的冲突仍需手动审核。画像最多选入 128 条记忆，仅当有序引用列表变化时发布新版本。用 `profile-set --exclude` 移出成员。当前画像隐藏失效引用，用 `profile --revision N` 查旧版时仍会检查当前成员资格和可见性。Markdown 输出到终端，不自动改写智能体指令文件。

## 可选的本机模型

以下示例假设你已有可信的本机服务，并实现了[对应接口](evaluation/README.md#local-model-contracts)。请替换示例模型名，删除用不到的能力。

```sh
export MNEMIC_LOCAL_MODELS='{"base":"http://127.0.0.1:8000","extract":"local-chat","embed":"local-embedding","rerank":"local-ranker","tokenizer":"local-chat"}'
printf '%s' 'Build the frontend with Vite.' | ./bin/mnemic extract --project research --confirm
./bin/mnemic recall --project research --query frontend --hybrid --models --token-budget 512
```

MCP 可使用 `serve --extract` 增加第七个工具，传入 `text` 和 `confirm: true`。使用 `serve --hybrid --models` 开启模型辅助检索。每次提取只处理一段批准的文本，最多写入一条智能体推断，不会后台读取聊天。启用模型前请阅读[数据边界](SECURITY.md)。

### 持久化语义检索

如果只需要向量检索，将下面的地址和模型名替换为可信本机服务的配置。

```sh
export MNEMIC_LOCAL_MODELS='{"base":"http://127.0.0.1:8000","embed":"local-embedding","embed_revision":"v1","min_cosine":0.3}'
./bin/mnemic index-status --project research
./bin/mnemic index --project research --confirm
./bin/mnemic recall --project research --query 'database choice' --hybrid --models
```

`index-status` 只查数量，不调用模型。可以用 `index` 提前建索引，也可以在首次向量检索时自动补齐。建索引会将**所有缺少向量的生效记忆**分批发送给本机嵌入服务，每批最多 32 条、记忆文本合计不超过 64 KiB。索引完整且项目非空时，嵌入服务只接收查询。任一批失败会停止检索，再次执行可接着补齐。修正、撤回和软删除会立即使旧向量失效。

各项目的 SQLite 分别保存归一化向量，按地址、模型名和可选版本隔离。同名模型替换权重后请更新 `embed_revision`。向量维度不一致时会停止检索。调整 `min_cosine` 可以复用索引，取值大于 0 且不超过 1，默认 0.3。它只限制向量匹配，关键词仍可能命中。召回和拒答之间的取舍见[检索实验](evaluation/README.md#retrieval-comparison)。

## 数据与升级

**打开已有 Go v1、v2 或 v3 项目前**，先停止所有访问该项目的进程，并完整复制私有数据目录。首次打开会在事务内自动升级到 SQLite 结构 v4，查询和导入预览也会打开数据库。回滚时请用原二进制文件和升级前的副本。v1 已发布版本的生效时间与记录时间均取记录时刻，部分旧评分和未生成版本的重复佐证无法重建。根据旧操作补出的决策轨迹带有 `pre-v4` 标记。

- `init` 会打印数据目录和稳定的项目 UUID。默认目录为 Go 用户配置目录下的 `mnemic`，macOS 上通常是 `~/Library/Application Support/mnemic`。自定义时，将 CLI 和 MCP 客户端的 `MNEMIC_HOME` 设为同一个专用绝对路径。
- 每个项目对应 `project-<name>.db`。请使用私有目录和文件，权限分别为 0700 和 0600。SQLite、导出文件和备份都以明文保存，详见[安全策略](SECURITY.md)。
- 对已升级的项目，`./bin/mnemic backup --project research --to "$HOME/research-snapshot" --confirm` 会生成并校验独立副本。目标目录必须尚不存在，父目录须已存在且可信。使用 `MNEMIC_HOME="$HOME/research-snapshot" ./bin/mnemic list --project research` 检查副本。`audit --project research` 可查看操作元数据。
- `purge --id MEMORY_ID --project research --confirm` 会永久移除已软删除的记忆及关联证据。旧备份、磁盘残留和仅含 ID 的引用可能保留。希望日后恢复时只做软删除。

### 导入旧版服务的记忆

准备一份**来源可信**的 `mnemic-memory-jsonl` v1 导出文件。指定源项目 UUID，目标项目须已初始化且为空。先运行第一条导入命令预览数量，核对后再加 `--confirm`。可先用[合成样例](internal/legacy/testdata/example.jsonl)在临时项目中试一次。

```sh
./bin/mnemic init --project migrated-demo
./bin/mnemic import-legacy --project migrated-demo \
  --source-project 01910000-1000-7000-8000-000000000001 < internal/legacy/testdata/example.jsonl
./bin/mnemic import-legacy --project migrated-demo \
  --source-project 01910000-1000-7000-8000-000000000001 --confirm < internal/legacy/testdata/example.jsonl
./bin/mnemic timeline --project migrated-demo --id 01910000-1000-7000-8000-000000000020
```

样例包含 1 条生效、1 条已删除、1 条已归档的记忆，4 个已发布版本、1 条迟到证据和 1 条未导入的观察。导入器在提交前校验摘要和引用关系，保留与版本关联的证据及来源 ID。未关联的观察、消息正文、向量、模型配置和旧审计记录均不会导入。归档状态不参与检索，也不能恢复。旧版 HTTP 接口、PostgreSQL 服务和聊天客户端仍独立保留。详见[导入边界和评测说明](evaluation/README.md)。

## 参与开发

可以[报告问题](https://github.com/sunerien/mnemic/issues/new?template=bug_report.yml)或[提出功能建议](https://github.com/sunerien/mnemic/issues/new?template=feature_request.yml)。发现潜在漏洞时，请按[安全策略](SECURITY.md)私下反馈。公开示例请使用虚构数据。

[命令入口](cmd/mnemic)、[MCP 适配器](internal/tools)和[查看页](internal/console)共用[存储与决策逻辑](internal/memory)。参见[贡献指南](CONTRIBUTING.md)、[行为准则](CODE_OF_CONDUCT.md)和[变更记录](CHANGELOG.md)。项目采用 [Apache 2.0](LICENSE) 许可证。
