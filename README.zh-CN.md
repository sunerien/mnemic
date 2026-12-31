<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/mnemic-dark.svg">
    <img src="assets/mnemic.svg" width="106" height="106" alt="Mnemic">
  </picture>
</p>
<h1 align="center">Mnemic</h1>
<p align="center"><strong>本地优先的 AI 智能体长期记忆引擎。</strong></p>
<p align="center">
  <a href="https://github.com/sunerien/mnemic/actions/workflows/ci.yml"><img src="https://github.com/sunerien/mnemic/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="go.mod"><img src="https://img.shields.io/badge/Go-1.25%2B-007FA4?logo=go&amp;logoColor=white" alt="Go 1.25+"></a>
  <a href="internal/tools"><img src="https://img.shields.io/badge/MCP-stdio-2558ca" alt="MCP stdio"></a>
  <a href="internal/memory/schema.sql"><img src="https://img.shields.io/badge/SQLite-FTS5-12608a?logo=sqlite" alt="SQLite FTS5"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-087F72" alt="Apache 2.0"></a>
</p>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

[快速开始](#快速开始) · [系统架构](#系统架构) · [回看决策](#回看决策) · [评测结果](#评测结果) · [接入 Codex](#接入-codex) · [本机模型](#可选的本机模型) · [数据与升级](#数据与升级)

**Atlas 的会话存在哪里？** 一月用的是 SQLite，三月迁到了 Redis。四月，智能体又翻到一份仍写着 SQLite 的部署指南。今天开发新功能该用哪个？如果要排查二月的故障呢？

Mnemic 让智能体在新会话里继续使用项目已有的决定。它保留每次变更的证据，遇到冲突时会比较来源和生效时间。查当前方案能得到 **Redis**，回到二月能查到 **SQLite**，还可以追溯四月那份指南为什么没能推翻迁移决定。

一个 Go 可执行文件就能运行，每个项目的记忆保存在独立的本地 SQLite 文件中。构建完成后，下面的示例可离线运行，无需模型、API Key 或数据库服务。智能体通过 MCP 访问同一份记忆，连接时不会自动导入对话或扫描代码。

## 快速开始

### 打开本地查看器

在 macOS 或 Linux 桌面环境安装 Bash 和 Go 1.25+ 后，从仓库根目录运行下面的命令。首次构建会下载 Go 依赖。打开旧版项目前，请先[备份数据](#数据与升级)。

```sh
./start.sh
```

脚本会编译 `bin/mnemic`，创建或重新打开本地 `demo` 项目，并在浏览器中打开只读查看器。新项目初始为空。要查看下方示例项目，运行 `./start.sh atlas`。再次启动同名项目会沿用已有数据。

要在同一个页面切换多个已登记的项目，请运行 `./start.sh --all`。首次使用请先[登记工作区](#按工作区使用记忆)。此链接可以查看所有已登记工作区的路径和记忆，请妥善保管。

如果浏览器没有自动打开，请复制终端输出的完整链接访问。查看器运行期间，能访问本机且持有该链接的人可以读取项目内容，请勿分享。按 Ctrl+C 停止服务。初始化后，如需手动启动且不自动打开浏览器，可运行 `./bin/mnemic web --project demo`。

### 试用命令行

构建需要 Go 1.25 或更高版本，首次构建会下载 Go 依赖。已有源码时，在仓库根目录从 `go build` 那一行开始。已有可执行文件时，只需用它的实际路径执行 `init`。

示例会把虚构数据写入本地**明文**数据库，请用新项目试跑。如果已有 `atlas`，请在下文统一换一个项目名。打开旧版数据库前，先看[数据与升级](#数据与升级)。

```sh
git clone https://github.com/sunerien/mnemic.git
cd mnemic
CGO_ENABLED=0 go build -trimpath -o bin/mnemic ./cmd/mnemic
./bin/mnemic init --project atlas
```

项目名以小写英文字母或数字开头，最长 64 个字符，也可以包含 `.`、`_` 和 `-`。重复执行 `init` 会重新打开原项目。固定项目模式下，其他命令遇到不存在的项目会报错，避免输错名字时新建空库。

### 记住一条决定

用固定的 `storage` 键表示会话存储方案，从标准输入传入具体值。第二条命令会在新进程中重新打开项目。

```sh
printf '%s' 'SQLite' | ./bin/mnemic observe --project atlas --key storage \
  --kind decision --source PROJECT_FILE --valid-at 2025-01-10T00:00:00Z --confirm
./bin/mnemic recall --project atlas --query storage
```

写入回执里应有 `"route":"create"`，检索结果里应有 `"current_value":"SQLite"`。记下检索结果中第一条记忆的 `id`，稍后用它查看时间线。

### 更新决定，再录入一条冲突证据

二月，另一份项目文件佐证了原方案。三月，维护者明确改用 Redis。四月，再录入那份部署指南的说法。下面每条记录的来源和更新意图都由操作者指定。

```sh
printf '%s' 'SQLite' | ./bin/mnemic observe --project atlas --key storage \
  --kind decision --source PROJECT_FILE --valid-at 2025-02-15T00:00:00Z --confirm
printf '%s' 'Redis' | ./bin/mnemic observe --project atlas --key storage \
  --kind decision --source USER_EXPLICIT --intent UPDATE --valid-at 2025-03-20T00:00:00Z --confirm
printf '%s' 'SQLite' | ./bin/mnemic observe --project atlas --key storage \
  --kind decision --source DOCUMENT --intent UPDATE --valid-at 2025-04-01T00:00:00Z --confirm
```

| 生效日期 | 证据 | 回执中的 `route` | 写入后的值 |
| --- | --- | --- | --- |
| 1 月 10 日 | 项目文件指定 SQLite | `create` | SQLite |
| 2 月 15 日 | 另一份文件佐证原方案 | `strengthen` | SQLite |
| 3 月 20 日 | 维护者明确改用 Redis | `supersede` | Redis |
| 4 月 1 日 | 部署指南仍写着 SQLite | `weaken` | Redis |

## 系统架构

同一个 Go 可执行文件提供四种入口。每个入口先确定项目，再打开对应的 SQLite 文件。命令行写入的决定，智能体下次启动就能查到，无需保持 Web 查看器运行。

[写入与审核](#记忆如何演变) · [检索与回放](#检索与查看) · [工作区登记](#按工作区使用记忆) · [本机模型](#可选的本机模型)

```mermaid
flowchart TB
    mcp["智能体 · MCP stdio<br/>internal/tools"] --> bind
    cli["终端 · CLI<br/>cmd/mnemic"] --> bind
    web["Web 查看器 · 可单独授权管理<br/>internal/console"] --> bind
    hook["Codex 提问钩子<br/>只读提示与记忆 ID"] --->|--workspace| ws
    bind["项目选择"]
    bind --> named["--project atlas<br/>按名称定位"]
    bind --> ws["internal/workspace<br/>核验 projects.json"]
    named --> home["用户数据目录<br/>project-atlas.db"]
    ws --> local["项目根目录<br/>.mnemic/memory.db"]
    home --> store
    local --> store
    store["internal/memory · Store<br/>每次打开一个项目"]
    store --> ingest["写入与审核<br/>准入与冲突消解"]
    store --> find["检索与回放<br/>internal/retrieval"]
    store --> view["查看历史<br/>决策时间线与项目画像"]
    ingest --> db
    find --> db
    view --> db
    db[("项目 SQLite 文件<br/>证据与版本<br/>FTS5 与向量缓存")]
    store -.-> models["可选本机模型<br/>internal/provider"]
    classDef core fill:#174ea6,stroke:#407bdb,color:#fff,stroke-width:2px
    classDef data fill:#0f6463,stroke:#27918d,color:#fff
    class bind,store core
    class db data
    classDef opt stroke-dasharray:5 4
    class models,hook opt
```

**项目边界** 命名项目保存在用户数据目录。工作区模式下，[工作区模块](internal/workspace) 会将项目路径、文件系统身份和 UUID 与仓库外的 `projects.json` 核对。登记表只保存定位和核验信息，记忆留在项目里。

**访问权限** [MCP 服务](internal/tools) 在启动时绑定一个项目，工具参数不能切换数据库。[Codex 钩子](cmd/mnemic/codex.go) 只返回固定提示和匹配的记忆 ID，正文需要另行检索。[查看器](internal/console) 的 `web --all` 可以在已登记的工作区之间切换，每次以只读方式打开所选项目。

### 一条决定如何保存在 SQLite 中

上面的 Atlas 示例写入了 **4 条证据，只发布了 2 个版本**。`records` 保存主题和当前版本号，`versions` 通过 ID 指向不可变的 `evidence`。查询 `current_memory` 时，SQLite 沿这条关系取出当前正文。

| 查询 | Atlas 返回什么 | 数据来源 |
| --- | --- | --- |
| 当前值 | Redis，版本 2 | `records → versions → evidence` |
| 变更历史 | 一月的 SQLite 和三月的 Redis | `versions` 中的两次发布 |
| 决策时间线 | 还包括二月的佐证和四月的冲突 | `observations` 记录来源、意图和双时间，`decision_trace` 记录每次决策后采用的证据 |
| 截至二月的回放 | SQLite，引用一月的证据 | [回放逻辑](internal/memory/replay.go) 按时间筛选后重新执行消解规则，当前版本仍为 2 |

## 回看决策

对同一个主题查两次，第一次使用全部可用证据，第二次把生效时间限定到二月。

```sh
./bin/mnemic recall --project atlas --query storage --hybrid --replay
./bin/mnemic recall --project atlas --query storage --hybrid --replay \
  --valid-at 2025-02-28T00:00:00Z
```

对比两次返回的 `memories[0]`。记忆的 `id` 相同，`current_value` 分别为 **Redis** 和 **SQLite**，各自的 `evidence_id` 指向支撑该答案的证据。回放不会改写当前决定。

想知道为什么更新的文档没有胜出，可以把下面的 `MEMORY_ID` 换成检索结果中的 `id`。

```sh
./bin/mnemic timeline --project atlas --id MEMORY_ID
./bin/mnemic replay --project atlas --id MEMORY_ID --without-authority
```

四月的记录显示 `weaken`，原因为 `authority`。维护者的明确更新比普通文档优先。第二条命令临时关闭来源优先级做只读对照，这时四月的记录因生效时间更晚而胜出，`selected.value` 变成 SQLite。

**补录历史时，要区分两个时间。** `--valid-at` 查某个时间点已经生效的事实，`--known-at` 查系统到那时已经收到的证据。如果今天才录入上面的记录，把记录时间截止到 2025 年 2 月就一条也查不到。两个参数都使用 RFC 3339 时间，包含边界时刻。

混合检索先匹配**当前生效**的记忆，再回放历史。旧值可能已经搜不到，建议用稳定的 `storage` 键查询。回放结果带证据 ID，不带版本号。每组最多回放 200 条观察，序列化后单条最多 16 KiB，总计最多 64 KiB，超限会报错。

## 记忆如何演变

智能体请求记住一句话时，用 `retain`。在本地录入有明确来源、意图和生效时间的证据时，用 `observe`。两条路径处理冲突的方式不同。

```mermaid
flowchart TB
    fact["retain<br/>已确认的事实"] --> explicit["比对主题与当前值"]
    event["observe<br/>指定来源与意图"] --> gate
    extract["extract<br/>可选本机模型"] -->|推断| gate
    gate["评估证据<br/>准入与冲突消解"]
    explicit -->|新增或重复| logged
    explicit -->|冲突| pending
    gate -->|PENDING| pending
    gate -->|WRITE| logged
    gate -->|SKIP| skipped["跳过候选"]
    pending["命令行审核<br/>批准前复核原版本"]
    pending -->|批准| logged
    pending -->|拒绝| rejected["不发布提案"]
    logged["记录证据与决策结果"]
    logged -->|佐证、削弱、忽略| keep["保留当前版本"]
    logged -->|创建、扩展、替换、撤回| publish["发布新版本<br/>更新检索索引"]
    classDef core fill:#174ea6,stroke:#407bdb,color:#fff,stroke-width:2px
    classDef data fill:#0f6463,stroke:#27918d,color:#fff
    class gate,pending core
    class logged,publish data
    classDef opt stroke-dasharray:5 4
    class extract opt
```

[写入事务](internal/memory/observation.go) 将证据、决策记录、必要的版本和索引变更与审计一起提交。待审核提案不会进入当前检索结果。批准已有记忆的变更时，[审核事务](internal/memory/write.go) 会复核原版本，防止旧提案覆盖后来的修正。

来源和意图由本地操作者指定。准入策略计算重要度、可信度、新颖性、未来效用和具体程度。低可信度的候选可能被跳过或进入待审核列表。普通提及 `ASSERT` 不会推翻冲突的现有决定，`UPDATE` 和 `CORRECT` 经过权威及时间比较，只有用户来源可以撤回。首次提案在获批前没有记忆 ID。详见[评测说明](evaluation/README.md)。

### 审核智能体提出的变更

`retain` 每次写入一条明确的事实，最长 8192 个字符。`key` 最长 128 个字符，用来标识同一个主题，系统会去掉首尾空白并转为小写。同一主题下重复提交相同的正文会追加证据。没有主题时，按去除首尾空白后的完整正文去重。

```sh
printf '%s' 'Atlas uses UTC for timestamps.' | ./bin/mnemic retain --project atlas --key timezone --confirm
./bin/mnemic recall --project atlas --query UTC
./bin/mnemic list --project atlas
```

首次写入应返回 `WRITE`，随后检索结果包含 `"abstained":false`，并在 `current_value` 中显示保存的决定。这个测试不需要智能体或模型服务。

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

执行 `./bin/mnemic web --project atlas`，打开终端打印的完整本机链接即可查看记忆、提案、版本、生效中记忆的决策轨迹和最新发布的项目画像。页面刷新后要重新打开原链接。按 Ctrl+C 停止查看服务。此链接无法修改记录。全部命令见 `./bin/mnemic --help`。

加上 `--hybrid` 后，混合检索会用倒数排名融合（RRF）合并 FTS5、主题和实体标签的匹配结果。可选 `--decay` 或 `--weights '{"keyword":0.7,"entity":0.3}'`。只有 CLI 的 `recall --hybrid --reinforce --confirm` 会显式强化选中证据，该实验不能与衰减、回放同时开启。

### 分析一次本地召回

在只读或管理会话中打开「召回分析」，输入查询即可运行与 `recall --hybrid` 相同的离线排序。每条结果显示当前证据 ID、关键词和实体各自贡献的分数，并可展开决策轨迹。页面说明未命中和仅展示前五条的原因。衰减默认关闭，勾选试算可查看记忆年龄、半衰期和分数变化。分析不使用模型、回放或强化，也不写入轨迹。切换项目会清空输入和结果。

页面统计当前项目可见的生效、已删除记录和待审核提案。其中，针对已有生效记录的待审核提案计为冲突，同一主题可以有多条。空间按 SQLite 已分配页计算，包含空闲页，不含日志和备份。召回频率以本项目最近最多 100 次已保存轨迹的请求为分母，包括未命中的请求。只有记忆和证据 ID 都相同才计入该条的命中次数。页面标出样本起止时间，缺失或无法解析时显示暂无数据。没有记录轨迹的请求不在统计中。

### 让任务进度比工程约束更快淡出

工程要求可以用 `observe --kind constraint` 记录。默认经过 365 天，工程约束的显著性降为原来的一半。决策和经验的半衰期为 90 天，个人偏好为 30 天，任务进度为 7 天。普通事实和旧版未分类的记忆保持原有基准值，历史证据保持不变。

```sh
./bin/mnemic retention --project research
./bin/mnemic retention --project research --days 180,60,14,3 --confirm
./bin/mnemic recall --project research --query 'local store' --hybrid --decay
./bin/mnemic retention --project research --reset --confirm
```

「衰减策略」展示保存值和默认值。管理会话支持预览和确认修改。天数必须是 1 到 36500 的整数，满足工程约束 ≥ 决策 > 偏好 > 进度。保存后，本项目后续请求会读取新设置。只有 `recall` 或 `serve` 带上 `--hybrid --decay` 时才会生效。临时使用 `--half-lives 90,30,7` 可覆盖后三项，须满足相同的顺序要求。

从创建时间或最近一次记录的确认时间起算。置顶到画像的记忆匹配查询后保持最高显著性，已删除或已撤回的记忆仍会排除。可选的 `--min-salience` 只过滤严格低于该值的记录。确认写入轨迹后，可以查看策略修订号、各类半衰期、低于阈值的数量和返回项的排序依据。重置策略会保留置顶和证据。若要导入旧版归档，请先在全新项目中导入，再调整策略。

### 跨主题追踪决策

先用 `get` 核实同一项目里两条生效中的记忆。将下面的占位符换成记忆 ID 和当前证据 ID。解除关联时使用创建关系时返回的关系 ID。

```sh
./bin/mnemic link --workspace --id DECISION --evidence-id DECISION_EVIDENCE \
  --relation depends_on --target CONSTRAINT --target-evidence CONSTRAINT_EVIDENCE --confirm
./bin/mnemic links --workspace --id DECISION --depth 2 --limit 10
./bin/mnemic recall --workspace --query storage --hybrid --links
./bin/mnemic unlink --workspace --id LINK_ID --confirm
```

从起点读向终点。决策可以依赖约束（`depends_on`），事件可以导致变更（`causes`），新规则可以替代旧规则（`supersedes`）。声明关系不会自动停用记忆。循环检查统一沿前置条件的方向追溯，遇到 `causes` 则反向追溯。可达记录超过 4096 条时拒绝写入。

`links` 双向查询，从近到远，最多走三层、返回 50 条关系、读取 512 行候选。若 `truncated` 为真，结果可能不完整。每条关系同时列出确认时的证据和查询时解析出的版本，方便发现后来发生的修正。加上 `--known-at RFC3339` 可查看历史发布状态，时间范围包含创建时刻，不含解除时刻。两端目前都须生效。删除会隐藏关系，恢复后可再次查看，永久清除会一并清除相关关系。CLI 混合检索可附带最多 20 条直接关系，不会注入关联正文。`--links` 不能和回放同时使用。

### 混合检索如何选择证据

[检索流程](internal/memory/search.go)先找到当前生效的记忆，再按需回放。查询 `storage` 能命中现在的 Redis 决定，随后把生效时间限定到二月，就能取回当时的 SQLite。只搜旧值 `SQLite` 可能在第一步就找不到这条记忆。

```mermaid
flowchart TB
    query["查询生效中的记忆"]
    query -->|默认| simple["FTS5<br/>最多 5 条匹配"]
    query -->|--hybrid| hybrid["收集候选记忆"]
    hybrid --> lex["FTS5 关键词"]
    hybrid --> ent["主题与实体标签"]
    hybrid -.-> vec["向量相似度"]
    lex --> fuse
    ent --> fuse
    vec --> fuse
    fuse["RRF 或加权融合<br/>可选衰减 · 前 20 条"]
    fuse -->|当前值| rank
    fuse -->|--replay| replay["回放历史证据<br/>--valid-at · --known-at"]
    replay --> rank["可选精排<br/>最多保留 5 条"]
    rank --> pack["可选 Token 预算<br/>复核当前证据"]
    simple --> result
    pack --> result["返回记忆与证据 ID<br/>或 abstained = true"]
    classDef core fill:#174ea6,stroke:#407bdb,color:#fff,stroke-width:2px
    classDef data fill:#0f6463,stroke:#27918d,color:#fff
    class fuse,replay core
    class result data
    classDef opt stroke-dasharray:5 4
    class vec opt
```

[排序模块](internal/retrieval)负责融合和预算裁剪。向量检索、精排和模型分词计数各自需要启用对应的[本机模型能力](internal/provider)。回放没有选出有效证据时，该候选会被移除，不会用今天的值补位。

### 在小窗口中选取任务记忆

```sh
./bin/mnemic recall --workspace --query storage --hybrid --context-policy task --token-budget 200
./bin/mnemic serve --workspace --hybrid --context-policy task --token-budget 200
```

`task` 会从最多 20 条匹配中选取最多 5 条完整记忆。排序考虑相关性、类型、证据新鲜度、置顶和已确认的前置或替代关系。它跳过重复的长文本，遇到放不下的条目仍会继续尝试后面的短条目。对照策略 `prefix` 在第一条放不下时停止。详见[权重、限制和实测漏选](evaluation/README.md#context-selection)。

两种策略都可离线运行。估算范围**只包括 context 字段**，用渲染后的 UTF-8 字节数除以三向上取整，包含 JSON 引号和转义、编号与换行。其他返回字段和宿主提示词不计入预算。`[1]` 对应 `memories[0].evidence_id`。没有条目能放下时返回 `abstained: true`，用量为零，不返回正文。`selection` 按 ID 和数量解释省略原因。省略 `--context-policy` 即可沿用普通检索或原有的 `--models --token-budget` 分词器路径。

### 结构化证据和项目画像

日常记录一句话用 `retain`，接入可信事件流用 `observe`。下面另建 `research` 项目，用 `Atlas` 作为主体，`persistence` 作为属性。重复执行同一条命令时，回执里会有 `duplicate` 标记。相同 UUID 对应不同输入会报错。请给新事件分配新的 UUID。

```sh
./bin/mnemic init --project research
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

## 评测结果

[本地实验报告](evaluation/RESULTS.md)分别检验历史回放、证据检索和模型回答。前两项使用合成历史，由固定规则生成答案。

| 实验 | 实测结果 |
| --- | --- |
| 20 个项目，共 100 道题 | 只读当前值答对 80 题。回放历史后，补齐了 20 道带时间条件的题，共答对 100 题。 |
| 20 组历史，每组 500 次会话 | 到第 500 次会话，仅查当前值答对 30/60。最多追溯两个先前版本时答对 60/60，与向量基线持平。 |
| LongMemEval Oracle 证据检索 | 使用关键词和主题时，有 413/470 道题在前五条结果中找到了至少一轮标注对话。加入未经训练的二值特征后为 430/470。 |
| 本地 Qwen2.5 0.5B 回答 | 在 1,900 token 预算下，按答案完全匹配计分，仅用当前记忆答对 33/100，取向量检索第一条的基线答对 53/100。 |

Oracle 已预先筛出相关会话。统计时排除了 30 道应拒答的问题，命中只表示找到了证据。生成的 Oracle 答案尚未经过独立质量评审。复现命令、对照设置和局限见[评测说明](evaluation/README.md)。

## 接入 Codex

### 按工作区使用记忆

希望直接问「这个项目用什么数据库？」时，从 Mnemic 源码根目录执行一次下面的命令。先用 `codex mcp list` 查看已有配置。如果已有同名服务，请在原配置里修改 `args`，避免覆盖自定义选项。工作区模式和下方的固定项目模式二选一。

```sh
CGO_ENABLED=0 go build -trimpath -o bin/mnemic ./cmd/mnemic
codex mcp add mnemic -- "$PWD/bin/mnemic" serve --workspace
```

在上面编译的目录执行 `M="$PWD/bin/mnemic"`，在同一个终端进入你信任的项目根目录，然后运行以下命令。**升级旧工作区时请先阅读下方迁移说明。**

```sh
"$M" init --workspace --confirm
"$M" projects
"$M" web --all --open
```

首次登记时可传 `--name "Atlas"` 设置显示名，默认使用文件夹名。控制台按名称和路径区分同名项目。按 Ctrl+C 关闭。仅查看当前项目可用 `"$M" web --workspace --open`。

重启 Codex，在目标项目里开启新会话。Mnemic 会提示智能体在项目任务前查询相关决定，发现值得长期保留的约定时先展示键名和原文，逐条征求同意。客户端决定是否遵循这些提示。可以先说「这个项目决定使用 SQLite」，核对并批准拟保存的内容，然后换个会话直接问「这个项目用什么数据库？」。同一主题有冲突时，用 `mnemic pending --workspace` 查看提案。

工作区模式支持 macOS 和 Linux。CLI、MCP 和提示钩子都使用最近的 Git 根目录，嵌套仓库和工作树各自独立。非 Git 目录沿用最近的已初始化祖先，否则以当前目录为根。MCP 启动后固定绑定一个项目，切换项目请重新连接。MCP 和钩子不会自动创建或信任数据库。

项目内的 `.mnemic/memory.db` 保存明文记忆，`config.json` 保存 UUID 和可选显示名。目录内的 `.gitignore` 防止普通 Git 操作误提交。不要强制添加这些文件。运行 `git clean -fdx` 或删除工作树前请另外备份。本机的 `projects.json` 位于用户配置目录下的 `mnemic` 或 `MNEMIC_HOME` 内，登记项目标识、名称、路径、文件身份和捕获设置，勿将它放入仓库。

**在浏览器管理项目**

原来的查看链接保持只读。在要管理的项目根目录另开一个授权会话。

```sh
"$M" web --manage --root "$(pwd -P)" --confirm --open
```

重复传入 `--root` 最多可授权 32 个可信目录，不会自动授权所有子目录。选中项目后，核对全路径和名称，再确认创建、登记、更新位置或移除登记。新项目在创建时生成 ID，已有项目请比对 UUID。更新位置要求原路径已不存在，且目录和数据库的文件身份保持不变。遇到副本、ID 冲突或权限异常时，请先在本机核实。目录丢失时可传入登记时的原绝对路径，移除登记会撤销捕获权限并保留项目文件。

不要分享链接。管理会话有效期 15 分钟，多个标签页共用一次选择。单次确认在一分钟后或切换项目时失效。点击「结束管理」撤销授权，或按 Ctrl+C 停止服务。若未收到响应，先运行 `"$M" projects` 检查结果。详见[授权和恢复说明](SECURITY.md#local-management)。

**修正、置顶和删除记忆**

通过管理链接，在生效记录中点击「修正」，核对原文和新内容后再确认。修正会产生新的用户证据，保留历史版本。JSON 内容仍需符合 JSON 格式。结构化键不变，实体标签留在原始证据上。如果其他标签页更新记忆或改变状态，请重新加载并核实后再操作。

- 「置顶到画像」相当于 `profile-set --include`。运行 `"$M" consolidate --workspace --confirm` 发布最新画像。「取消置顶」会立即隐藏对应引用。置顶可免于可选的时间衰减，证据权威和访问权限保持不变。
- 「删除记忆」使记录退出召回，保留历史并拒绝关联的待审提案。请核对受影响的提案数。在「已删除」中点击「恢复记忆」时仍需单独确认。恢复保留原画像成员资格，不恢复提案或向量缓存。旧版归档记录不允许恢复。控制台不提供永久清除操作。

**逐条审核提案**

在「待审核」中对照当前决定和提案。页面展示已记录的证据 ID、来源、时间和置信度，直接通过 `retain` 提交的冲突没有准入评分。在管理会话中点击「采纳提案」或「拒绝提案」，核对后果后再确认。采纳会发布用户修正，首次提案的主题仍为空时会创建第一版。拒绝不改变当前决定。

如果原版本已变更、首次提案对应的主题已有记录，或带评分的提案已超过七天清理期限，控制台不允许采纳。发生冲突时请重新核对。终端沿用原有人工审核规则，直到执行整理移除已过期项。未评分的直接冲突不会自动过期。查看链接只能对照内容。

**工作区备份与旧版导入**

按需在终端授权以下任一操作。请使用绝对路径，父目录应可信，且位于已授权工作区和 Mnemic 配置目录之外。备份目录必须尚未创建。导入前准备一份私有文件（0600、单一硬链接、最多 16 MiB），将 `SOURCE_UUID` 替换为源项目 ID。

```sh
"$M" web --manage --root "$(pwd -P)" --confirm --open --backup-to "$HOME/atlas-snapshot"
# 在全新的空目标工作区执行
"$M" web --manage --root "$(pwd -P)" --confirm --open \
  --import-from "$HOME/legacy.jsonl" --source-project SOURCE_UUID
```

- 点击「备份项目」，核对工作区 ID 和目标目录。快照包含确认时的历史版本、待审核提案和已删除记录。完成后核对校验回执并妥善保管明文副本。
- 对旧版服务导出的 JSONL v1 文件，点击「预览旧版导入」，核对源项目、导出 ID、目标和各项数量。取消不会写入。文件变动、校验失败、主题冲突或目标已有数据时无法导入。更换文件需要重启管理会话。
- **恢复演练**只在独立副本上进行。将 `STORE` 替换为回执文件名中 `project-` 和 `.db` 之间的部分。备份前选取一条记录，记下原记忆 ID、版本历史与待审核列表。执行下列命令，对照证据 ID、历史版本和提案 ID。保留原工作区和备份。

```sh
REHEARSAL=$(mktemp -d)
cp "$HOME/atlas-snapshot/project-STORE.db" "$REHEARSAL/"
MNEMIC_HOME="$REHEARSAL" "$M" list --project STORE
MNEMIC_HOME="$REHEARSAL" "$M" history --project STORE --id MEMORY_ID
MNEMIC_HOME="$REHEARSAL" "$M" pending --project STORE
```

不要将 SQLite 副本覆盖到正在使用的数据库。传输中断后先检查目标状态再重试。

**迁移、移动和恢复**

1. 停止使用该项目的进程。在旧工作区的原路径执行 `"$M" migrate --workspace`，核实预览中的路径、旧库名和 UUID。用实际 UUID 替换下文的 `UUID`。
2. 执行 `"$M" migrate --workspace --id UUID --confirm`。它保留原库，先在本机配置目录中生成并验证备份，再复制到工作区。记录输出的 `backup` 路径，用 `"$M" list --workspace` 检查结果。若在发布前中断，确认没有 `.mnemic` 后可重试。若目录已生成但未登记，请按下一步确认，切勿覆盖。
3. 移动整个项目后，检查来源和 `.mnemic/config.json`，在新目录执行 `"$M" register --workspace --id UUID --confirm`。旧副本仍在时拒绝重复登记。要改用副本，先用 `"$M" forget --id UUID --confirm` 撤销旧登记，文件保持不变。切勿信任从陌生仓库取得的数据库。
4. 回滚时停止进程，另存当前目录，撤销登记。使用迁移预览中的旧库名替换 `OLD_NAME`，通过 `"$M" list --project OLD_NAME` 访问原库，或用 `MNEMIC_HOME="/备份目录" "$M" list --project OLD_NAME` 打开备份。回滚不会合并迁移后的变更。

### 在指定工作区复用个人偏好

个人偏好默认关闭。例如，你平时喜欢深色界面，但某个项目要求浅色。在已初始化的工作区，先保存个人默认值，再单独授权当前工作区使用**全部现有和将来新增的偏好**。其他受信工作区只需重复授权步骤。授权后重新连接 MCP。

```sh
printf '%s\n' 'Use a dark palette' | "$M" preference-set --key palette --confirm
"$M" preferences --personal
"$M" preferences --workspace --enable --confirm
"$M" recall --workspace --query palette
"$M" preferences --workspace
```

查询词命中偏好主题时，`preferences.items` 最多返回五条。主题去除首尾空格、转为小写后，若项目中有同名的生效决定，则优先采用项目决定（`project_override`）。即使预算容不下该决定，也不会退回个人值。没有同名决定时才返回个人默认值（`personal_fallback`）。顶层 `memories` 和 `abstained` 仍只描述项目。启用离线上下文策略后，`preferences.context` 只使用剩余估算额度。模型辅助检索、历史查询、钩子、轨迹、项目导出和备份均不包含个人偏好。

用 `preferences --personal` 查到当前 ID，再用 `preference-set --key palette --id OLD_ID --confirm` 从标准输入修改值。每次更正都会返回新 ID。`preference-delete --id CURRENT_ID --confirm` 会从个人库全局删除这一项，`preferences --workspace --disable --confirm` 只撤销当前工作区的授权。下一次召回会重新核验权限。个人库是仓库外 Mnemic 私有目录下的明文 `personal.db`，最多保存 128 条单行偏好，主题最多 128 个字符，值最多 512 个字符。只保存你愿意让接入端看到的信息。

### 在 Codex 中按需提示项目决定

要在一个受信工作区启用提示，把已有 MCP 服务的参数改成 `["serve", "--workspace", "--task-hints"]`，不要固定服务的工作目录。如果自定义了 `MNEMIC_HOME`，先导出该变量，在 MCP 服务配置里添加 `env_vars = ["MNEMIC_HOME"]`，再启动 Codex。

将以下[钩子](https://developers.openai.com/codex/hooks/)加入项目私有的 `.codex/config.toml`，把示例路径替换为可信可执行文件的绝对路径。Mnemic 只需配置一个 `UserPromptSubmit` 处理器。重启 Codex，在 `/hooks` 中逐项核对后再信任。

```toml
[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = '"/absolute/path/to/mnemic/bin/mnemic" codex-hook --workspace'
timeout = 5

[[hooks.UserPromptSubmit]]
[[hooks.UserPromptSubmit.hooks]]
type = "mcp_tool"
server = "mnemic"
tool = "task_hints"
input = { session_id = "${session_id}", cwd = "${cwd}", prompt = "${prompt}" }
timeout = 5
```

- **启动会话**　命令钩子检查工作区登记信息，返回固定指引，不读取对话文件。客户端不支持 `SessionStart` 时可省略这一段。MCP 连接就绪后，提问钩子可以独立工作。
- **首次相关提问**　保存一条包含“数据库”的决定，再问“我们选了什么数据库？”客户端把提问、工作目录和会话 UUID 发给本机工具。工具核对目录与服务启动目录一致后，检索去除首尾空白后的前 1,000 个字符，最多使用 32 个不同词项。检索会过滤部分常见问句用词和单字，可能漏掉同义表达。完整 JSON 参数上限为 64 KiB。
- **核实证据**　钩子最多提示三组当前生效的 `id` 和 `evidence_id`。智能体可以把两者一同传给 `get_memory`。记忆已失效或证据已变更时返回 `NOT_FOUND`。没有新匹配时返回 `{}`。每个服务进程只在内存中保留最近 128 组会话和证据 ID。证据更新、新会话、缓存淘汰或进程重启后可能再次提示。
- **隐私与停用**　Mnemic 不保存提问。钩子不调用模型，也不会把记忆正文写入提示。客户端决定如何记录日志、是否获取正文以及哪些内容交给模型。移除这两段配置和 `--task-hints` 后重启即可停用，普通 MCP 接入无需钩子。

**仅支持命令钩子时**　可以在 `UserPromptSubmit` 中复用上方的启动命令，替换 MCP 处理器。这个无状态命令接受最多 256 KiB 的事件，每次返回固定指引和最多五个生效记忆 ID，不跨轮去重，也不校验证据版本。

### 固定使用一个项目

在仓库根目录执行 `echo "$PWD/bin/mnemic"`，把输出的绝对路径填到 Codex MCP 配置的 `command` 中。使用初始化时的项目名和系统账户。

```toml
[mcp_servers.mnemic]
command = "/absolute/path/to/mnemic/bin/mnemic"
args = ["serve", "--project", "atlas"]
```

其他支持 stdio 的客户端也可以使用相同的命令与参数。客户端按需启动 `serve`，标准输出专供 MCP 协议使用。不同工作区请分别配置项目名。切换工作目录不会自动切换项目。工具调用时机以及哪些结果会发给模型，取决于客户端。

默认采集模式下，客户端会列出下面七个工具。在新会话中可以问「用 `recall` 查 Atlas 的 `storage`。当前用什么存储？附上证据 ID，查不到就直接说明。」按上面的示例，应查到 Redis。保存新决定前，让智能体展示原文和主题，并在客户端为每次变更开启确认。

| 工具 | 参数 | 结果 |
| --- | --- | --- |
| `recall` | `query` | 最多五条生效中的匹配项，未命中时 `abstained` 为真 |
| `list_memories` | 可选 `q`、`limit`、`offset` | 按字面子串筛选生效中的记录 |
| `get_memory` | `id` | 单条生效记录和当前证据 ID |
| `suggest_memory` | 单条 `text`，可选 `key` 和 `event_id` | 只读预览，给出建议的主题和操作 |
| `retain` | `text`、可选 `key`、`confirm: true` | 证据 ID 和写入或待审核决定 |
| `list_pending` | 可选 `limit`、`offset` | 待审核提案和当前版本 |
| `delete_memory` | `id`、`confirm: true` | 软删除并拒绝该记录尚未处理的提案 |

工具返回 JSON 文本。列表默认每页 20 条，最多 100 条。结果超过 2 MiB 时需要减小分页数量。记忆内容应作为待核实的资料使用。客户端能够自行设置 `confirm`，所以也要在客户端落实人工确认。

#### 选择采集模式

先查看当前项目的设置。命名项目可把 `--workspace` 换成 `--project atlas`。

```sh
./bin/mnemic capture --workspace
./bin/mnemic capture --workspace --mode drafts --confirm
./bin/mnemic pending --workspace
./bin/mnemic capture --workspace --mode manual --confirm
```

| 模式 | MCP 客户端的行为 |
| --- | --- |
| `manual` | 不提供主动建议，手动提出并确认每次写入。 |
| `confirm`（默认） | 先预览陈述，逐条确认后写入。 |
| `drafts` | 客户端预览一条符合规则的用户陈述后，可把原文、主题、事件 ID 和预览 ID 交给 `queue_suggestion`。只有本地审核通过后才生效。 |

命令行和 MCP 会话说明会显示当前模式。切换后请重新连接。提交建议前，服务会重新核实授权。切回 `manual` 或 `confirm` 后，旧会话也无法继续添加草稿。已有草稿仍可在本地用 `review --id … --accept --confirm` 审核，也可改用 `--reject` 拒绝。整理操作可以让超过七天的草稿过期，不会自动发布。

草稿需要在 macOS 或 Linux 本机明确授权，并由客户端按说明调用。服务不监听对话。请将 `MNEMIC_HOME` 放在代码仓库之外。重新注册工作区后采集模式恢复为 `confirm`。命名项目的设置保存在用户私有目录，并绑定数据库身份。详见[采集安全决策](SECURITY.md#capture-decision)。

#### 先预览一条决定

向 `suggest_memory` 提供一条已确定的陈述，最多 512 个字符。例如「会话存储改用 Redis。」会建议主题「会话存储」。已有其他主题名时可直接传入 `key`。本地规则只识别部分中英文句式。问题、计划、日志、疑似凭据和无法识别的内容应跳过。预览不写入数据库，也不调用模型。

- `new` 表示新建，`corroborate` 为相同原文增加独立证据。`conflict` 会列出当前值、版本和证据 ID，确认后进入本地审核。
- 在逐条确认模式中展示完整主题和原文。获得确认后调用 `retain`，传入这两项、返回的 `event_id`、`preview_id` 和 `confirm: true`。重试时复用事件 UUID，重启后也一样。`duplicate` 表示同一事件已经提交，`skip` 表示没有建议。
- 版本变化后需要重新预览和确认。已删除的主题需先显式恢复。预览 ID 只用于核对状态，MCP 客户端仍须落实人工确认。

需要历史记录时，在 `serve` 启动参数里加上 `--history`，即可多用六个只读工具。`memory_links` 根据 `id` 查找已确认的关系，可选参数有 `depth`、`limit` 和 `known_at`。`get_profile` 读取已发布的项目画像。`memory_timeline` 展示决定的演变和争议证据。`memory_lineage` 接收记忆 `id`、当前 `evidence_id` 和 `depth`（1 或 2），回溯已发布版本。`replay_memory` 按 ID 回放一条记忆。`recall_at` 按问题检索，需提供 `valid_at` 或 `known_at`，也可以同时提供。开启后，客户端能看到部分生效记忆的旧值。如果只需当前值，请保留默认配置。

用 `serve --project atlas --hybrid --replay` 启动时，普通 `recall` 调用会使用混合检索和回放。如果还要指定历史时间点，请另加 `--history`。

### 常见问题

- **看不到工具。** 检查 `command` 是否为可执行文件的绝对路径。用客户端所在的系统账户运行 `./bin/mnemic list --project atlas`，确认项目能打开。
- **检索返回 `"abstained":true`。** 核对两个进程的项目名和 `MNEMIC_HOME`，再用固定的主题键查一次。如果缺少刚提交的变更，用 `pending` 查看待审核提案。
- **智能体只能看到当前值。** 在参数数组中加入 `--history`，通过客户端重启服务。让智能体调用 `recall_at`，将 `query` 设为 `storage`，`valid_at` 设为 `2025-02-28T00:00:00Z`。

## 可选的本机模型

以下示例沿用[结构化证据示例](#结构化证据和项目画像)中的 `research` 项目，假设你已有可信的本机服务，并实现了[对应接口](evaluation/README.md#local-model-contracts)。请替换示例模型名，删除用不到的能力。

```sh
export MNEMIC_LOCAL_MODELS='{"base":"http://127.0.0.1:8000","extract":"local-chat","embed":"local-embedding","rerank":"local-ranker","tokenizer":"local-chat"}'
printf '%s' 'Build the frontend with Vite.' | ./bin/mnemic extract --project research --confirm
./bin/mnemic recall --project research --query frontend --hybrid --models --token-budget 512
```

MCP 可使用 `serve --extract` 增加额外的工具，传入 `text` 和 `confirm: true`。使用 `serve --hybrid --models` 开启模型辅助检索。每次提取只处理一段批准的文本，最多写入一条智能体推断，不会后台读取聊天。启用模型前请阅读[数据边界](SECURITY.md)。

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

**打开数据库结构为 v1 至 v5 的 Go 项目前**，先停止所有访问该项目的进程，并完整复制私有数据目录。首次以可写方式打开时会在事务内升级到 SQLite 结构 v6，包括以可写方式打开数据库的 CLI 查询。只读工作区查看器仍可读取 v4 和 v5，读取 v4 时使用默认半衰期。回滚时请用原二进制文件和升级前的副本。v1 已发布版本的生效时间与记录时间均取记录时刻，部分旧评分和未生成版本的重复佐证无法重建。根据旧操作补出的决策轨迹带有 `pre-v4` 标记。

- `init --project NAME` 会打印数据目录和稳定的项目 UUID。默认目录为 Go 用户配置目录下的 `mnemic`，macOS 上通常是 `~/Library/Application Support/mnemic`。自定义时，将 CLI 和 MCP 客户端的 `MNEMIC_HOME` 设为同一个专用绝对路径。
- 每个具名项目对应 `project-<name>.db`。请使用私有目录和文件，权限分别为 0700 和 0600。SQLite、导出文件和备份都以明文保存，详见[安全策略](SECURITY.md)。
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
