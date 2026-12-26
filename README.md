# Mnemic

面向长周期编程任务的智能体长期记忆系统（设计事实来源：Issue #1 Proposal；架构：Issue #42）。

## Quickstart

前置：Node.js ≥ 22.9（dev 脚本依赖 --env-file-if-exists）、pnpm ≥ 10。

### macOS 本地向导

已用 Homebrew 安装并初始化 PostgreSQL 17 或 18 和匹配的 pgvector、沿用本机默认信任认证时，在仓库根目录运行：

```bash
./start.sh
```

浏览器打开后选择或创建项目。可直接进入记忆中心，也可补齐 DeepSeek 和阿里云百炼的 Key，确认模型名称后保存并开始对话。保存不会探测模型；发送消息可能计费。按 Ctrl+C 停止，已在运行的数据库会保留。

仅用于个人本地开发。脚本固定使用本机 5432 的 `mnemic` 库并执行迁移，在根目录 `.env` 补齐缺失的认证 Token 和加密主密钥。请妥善保管该文件。首次使用、手动连接和清理见[本地向导说明](docs/local-setup.md)。

### 手动启动

```bash
# 1. 起依赖（PostgreSQL 17 + pgvector）
#    本地开发（macOS，原生安装，推荐）：
brew install postgresql@17 pgvector
brew services start postgresql@17
createuser mnemic -d -P   # 密码示例：mnemic（仅本地）
createdb mnemic -O mnemic
psql -d mnemic -c "CREATE EXTENSION IF NOT EXISTS vector;"
#    集成测试独立库（#3 起；不碰开发库数据）：
createdb mnemic_test -O mnemic
psql -d mnemic_test -c "CREATE EXTENSION IF NOT EXISTS vector;"
#    仅本地 PG 的等价容器环境（不要与已占用 5432 的原生 PG 同时运行）：
#    docker compose -f docker-compose.dev.yml up -d

# 2. 安装与全量校验
pnpm install
pnpm -r run lint && pnpm -r run typecheck && pnpm -r run test && pnpm -r run build

# 3. 执行数据库迁移（全新库必须；幂等，可重复执行）
pnpm --filter @mnemic/server db:migrate

# 4. 启动记忆服务
#    先复制并填写 .env；MNEMIC_AUTH_TOKEN 必填（生成：openssl rand -hex 32）
pnpm dev:server

# 5. 验证
curl http://localhost:3000/health   # {"status":"ok"}

# 6.（可选）启动 Web 记忆中心
pnpm dev:web                      # http://localhost:5173，输入项目 UUID 和服务端 Token
```

环境变量见 `.env.example`（复制为 `.env` 后填写，**真实凭据不入库**）。
服务端 Token 必须为 32–256 位 Bearer 字符，旧示例 `change-me` 或空值会拒绝启动。
单用户 Token 可操作所有项目；原生启动默认只监听环回。
配置、轮换和日志边界见 [鉴权说明](docs/authentication.md)。
启动后可浏览 `http://127.0.0.1:3000/docs` 的静态 API 参考，无需 Token、不会执行 API；
原始契约与边界见 [OpenAPI 说明](docs/openapi.md)；三槽位配置、项目准备与记忆 API 闭环见
[中间件接入指南](docs/integration-guide.md)。
全栈 Compose、Caddy HTTPS、VPS 操作和备份升级见 [部署指南](docs/deployment.md)，使用独立的 `deploy/.env`；
真实 VPS 与公共证书签发/续期仍待环境验收，不等于已验证公网部署。

## CLI：诊断、对话与记忆查看（Issue #19）

### 检查服务与模型配置

服务启动后，构建并检查服务端连接与统一模型配置：

```bash
pnpm build
# CLI 不自动加载 .env，需先在 shell 导出与服务端一致的 MNEMIC_AUTH_TOKEN
pnpm cli doctor
# 服务不在本机默认端口时
pnpm cli doctor --server http://127.0.0.1:3000
# 显式探测 chat / extraction / embedding：实际调用模型，可能计费
pnpm cli doctor --probe
# 供脚本读取的纯 JSON（直接调用构建产物，避开 pnpm 的脚本提示）
node apps/cli/dist/index.js doctor --json
```

CLI 只通过 shared HTTP client 调用服务端，不直连数据库，不保存或读取本地模型 Key。
从 shell 环境读取 `MNEMIC_SERVER_URL` 和 `MNEMIC_AUTH_TOKEN`，默认不自动加载 `.env`；
`--server` 优先于环境变量。只读诊断使用 `GET /v1/doctor`；计费探测使用
`POST /v1/doctor/probe`，要求 `Content-Type: application/json` 和请求体 `{}`。
GET 不接受 `probe` 等查询参数；通过鉴权后，探测接口仍仅供 CLI：携带 `Origin` 的请求返回 403，
无 Origin 但非 JSON 的请求返回 415。这是额外的跨站触发防护，不替代 Token 鉴权。

默认仅读取数据库、向量列维度和加密的三槽位配置，模型可用性显示 `SKIP`；
`--probe` 使用固定的诊断文本探测两个文本槽位和一个 embedding 槽位，关闭自动重试，
每槽位 15 秒中止信号，doctor 每次 HTTP 请求 25 秒超时。探测不写入记忆、Evidence 或 Trace。
除健康检查和精确 GET/HEAD 静态文档路径外，业务接口均需 Bearer Token。doctor 的 `authentication: OK` 表示当前请求已验证；
缺失或错误 Token 返回 401，模型检查仍独立报告 SKIP/OK/ERROR。

退出码：0 = 未检测到错误（仍可能有 `SKIP`），1 = 诊断或网络失败，2 = 参数错误。

### 对话与查看引用记忆

在交互终端中使用已有项目 UUID（替换下方尖括号占位）：

```bash
pnpm cli chat --project <项目UUID>
# 退出对话后，用回答中的记忆 ID 查看当前值和版本出处（只读）
pnpm cli memory <记忆ID> --project <项目UUID>
# 供脚本读取的纯 JSON
node apps/cli/dist/index.js memory <记忆ID> --project <项目UUID> --json
```

chat 使用服务端三槽位配置，输入会写入对话并触发后台记忆提取，调用模型可能计费。
回答展示引用的记忆 ID、版本 ID 和摘要；无记忆、历史或文件依据时明确显示“不记得”。
`/new` 提交旧会话后新建；生成中按 ESC / Ctrl+C 请求中断，确认保存后可在当前会话继续。
空闲时 `/exit` 或 Ctrl+C 提交退出；其他命令执行中 Ctrl+C 等待该命令完成后提交退出。
提交不等于提取和索引已完成，新会话立即查询可能尚未召回刚告知的事实。

CLI 实时展示 SSE 回答；收流预算 600 秒（服务端生成预算 300 秒），取消确认最多等待 10 秒，memory 请求 25 秒。
断线或保存未确认时保留已收到片段，不自动重试或续写；用 `/resume 当前会话UUID` 查询已保存历史后继续。
完整的“告知 → 新会话召回 → 更新 → 拒答”演示及排错见 [CLI 演示](docs/cli-demo.md)。
Web 连接表单也需输入服务端 Token；只在本页内存中保留，刷新或更换后需重新输入。

### 引用项目文件

```bash
pnpm cli chat --project <项目UUID> --root /absolute/project
```

对话中输入 `解释 @src/index.ts`、`比较 @"src/a b.ts" @README.md` 或 `概览 @docs/`，
按 Tab 补全当前光标处路径（只读目录，不发送）。目录附直接子项清单与固定规则选出的关键文件。
路径相对 `--root`，未指定时使用启动目录；非法引用保留输入并阻断发送，不自动当普通聊天重试。
超大文本会截断并提示；单文件正文最多 16 KiB、附件总正文 64 KiB，目录清单也计入预算。
准备读取时 ESC / Ctrl+C 取消本次发送；开始生成后沿用流式中断与保存确认机制。

引用会将文件内容发送给所配置服务端及其模型，`read-only` 模式也允许这类读取和对话发送。
附件正文和元数据路径在服务端按已知 Secret 模式脱敏后保存，不保证发现所有秘密；请使用可信服务端，
不要把凭据放进聊天文字或文件名。路径越界、链接和常见密钥路径会被拒绝。引用不会触发文件写入，
数据块仍不保证模型能抵抗文件中的恶意指令。
完整语法、提示与限制见 [CLI 文件引用](docs/cli-file-references.md)。

### 项目技能

在会话中输入 `/skills` 查看项目根目录下的技能。核对文件内容后用 `/skills on` 启用。匹配的指令会随当轮消息发送给服务端和模型。输入 `/skills off` 可关闭，换会话也会关闭。仓库提供[导师周报](skills/tutor-weekly-report/SKILL.md)和 [README 草稿](skills/readme/SKILL.md)两个示例。详见[技能格式与使用示例](docs/project-skills.md)。

### 本地文件工具

在已连接的 CLI 会话中输入 `/tool` 查看命令。路径相对 `--root`，省略时使用启动目录。
文件内容留在终端，CLI 向服务端上报调用状态和路径摘要。要把文件送入对话，请使用上面的 `@路径`。

```text
/tool list_dir {"path":"."}
/tool read_file {"path":"README.md"}
/permissions confirm
/tool write_file {"path":"note.txt","content":"hello\n"}
```

默认只读。审批提示中按 `1` 允许本次写入，按 `n` 拒绝。**写入会替换整个文件**，覆盖每次都要单独确认。
自动模式仅对受信目录内的新建文件免问。详见[文件工具与审计](docs/cli-file-tools.md)。

### 同步 AGENTS.md

在 Web「项目画像」的最新版本上点「下载 AGENTS.md」可得到新文档。已有手写规则时，在目标项目根目录启动 CLI，进入会话后用 `/permissions confirm`，再输入 `/agents`。检查预览并单次确认，CLI 只更新维护区。再次发布画像后可重复执行。[写入边界和失败处理](docs/project-profile.md#同步-agentsmd)

## 记忆修正与消解历史 API

- `POST /projects/:projectId/beliefs/:id/correct`，JSON 请求体 `{ "value": "新值" }`
- `GET /projects/:projectId/beliefs/:id/resolutions`，按记录时间升序返回历史

路径参数必须为 UUID（非法返回带字段错误的 400）。信念不存在或不属于该项目均返回 404；
旧的 `/beliefs/:id/correct`、`/beliefs/:id/resolutions` 路由已移除。
shared client 对应方法为 `correctBelief(projectId, beliefId, value)` 和
`listResolutions(projectId, beliefId)`，Web 已同步调用。

已软删除的记忆修正返回 409，需先显式恢复；已撤回（retracted）的记忆仍可通过人工修正恢复生效。
修正的状态检查与写入共享数据库事务和行锁，避免并发删除被修正覆盖。
项目参数只限定数据范围，不代表用户权限；当前单用户 Bearer Token 可访问全部项目。

评分字段统一返回 JSON `number | null`：记忆列表/详情的 `confidence`、`salience`、`importance`，
版本的 `confidence`，以及消解历史的 `confidenceBefore`、`confidenceAfter`。
例如数据库 `0.875` 返回数字 `0.875`，0 和 null 保持原值；正文及其他 JSON 内容不转换。
数据库仍使用 numeric 存储，shared client 可直接使用数值方法。

`manual-corrections` 为项目专用的保留会话标题，每个项目最多一条；普通会话仍可重名。
普通创建接口 `POST /v1/conversations` 使用该保留标题时返回 400，并在 `errors` 中标明 `title` 字段。
迁移 `0008` 保留最早的专用会话，将历史重复项改名为 `manual-corrections:legacy:<原ID>`；
会话 ID、消息外键、时间和元数据不变，旧出处链接仍可访问。
升级时先停旧服务，执行 `pnpm --filter @mnemic/server db:migrate`，再启动新版；
迁移会短暂锁住会话表，旧代码不支持新的唯一冲突处理，不应与迁移并行运行或单独回退旧代码。

### 查看用量与估价

对话内 `/usage` 查看当前项目近30天用量，`/usage --current` 限定当前物理会话；
可加 `--from` / `--to`（带时区 ISO 时间）与 `--group-by model` 等分组参数。
Web 连接项目后点击「用量」，可按时间和会话筛选并刷新，不调用模型。

未报告 token 不等于零，未估价调用不包含在已知金额中；费用只按服务端显式单价配置估算，非账单。
后台提取与索引可能晚于回答落记录。使用与完整验收口径见 [用量客户端](docs/client-usage.md)，
CSV/JSON 分页导出与价格配置见 [用量 API](docs/usage-reports.md)。

### 调试日志

配置数据库和 master key 后，正式服务使用持久提取队列；消息与任务一起落库，崩溃后续跑，
向量索引异步完成。启动会补处理尚未提取的历史消息，可能产生模型用量。
重试、死信与旧数据边界见 [任务队列](docs/task-queue.md)。

调试期可在服务端设置 `MNEMIC_DEBUG=1`，输出聊天写回与检索的结构化元数据轨迹。
默认关闭且只记录元数据。如确需查看脱敏后的 prompt 与模型生成文本，还须显式设置
`MNEMIC_DEBUG_CONTENT=1`；正文可能含业务秘密和 PII，使用前应管理日志权限与保留期限。
范围、省略条件和安全边界见 [调试轨迹](docs/debug-traces.md)。
本地查看已有日志快照（默认仅元数据，`--content` 才显示已有正文）：

```sh
pnpm cli debug --file /绝对路径/server.snapshot.jsonl --project <项目UUID>
```

该命令不联网、不调用模型，也不会开启服务端调试；快照和终端输出仍需按敏感资料保护。

## 仓库结构

```text
apps/server        记忆服务（Fastify 5 + Drizzle + PostgreSQL/pgvector）
apps/cli           CLI 客户端（doctor、Ink 对话、只读记忆详情）
apps/web           Web 记忆中心（Vue 3 + Vite + Tailwind 4）
packages/shared    类型 + API 客户端 + 统一错误模型
scripts/spike      可行性验证脚本
docs/adr           架构决策记录
```

## 工程约定

- 分支：`<type>/<issue>-<slug>` 短生命周期分支，squash 合并后即删
- Commit：Conventional Commits；分支名与提交/PR 标题用英文（项目约定，正文可中文）
- 统一错误模型：RFC 7807 problem+json（`packages/shared`）
