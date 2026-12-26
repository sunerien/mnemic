# 用 Claude Code 或 Cursor 读写项目记忆

客户端通过本地 stdio 启动 `apps/mcp-server`。适配器用 HTTP 访问现有 Mnemic 实例。选用和 Web、CLI 相同的服务地址与项目 UUID，就能查看同一组记忆。每个进程固定一个项目，无需额外的数据库或监听端口。

## 构建和连接

先按[接入指南](integration-guide.md)准备服务端、项目和模型配置。写接口需要服务端数据库、鉴权和主密钥。**客户端只需要服务地址、项目 UUID 和服务端 Token**，不要给它数据库密码、主密钥或 Provider Key。

在仓库根目录构建适配器和共享包。

```sh
pnpm install --frozen-lockfile
pnpm --filter @mnemic/mcp-server... run build
realpath apps/mcp-server/dist/index.js
```

把最后输出的绝对路径填进下方 `args`。将 UUID 和 Token 占位符替换为自己的值。Token 使用原值，不加 `Bearer ` 前缀。示例配置仅供本机使用，文件权限设为 `0600`，不要提交到仓库。若 GUI 找不到 Node，把 `command` 换成 `command -v node` 返回的绝对路径。

```json
{
  "mcpServers": {
    "mnemic": {
      "command": "node",
      "args": ["/absolute/path/to/mnemic/apps/mcp-server/dist/index.js"],
      "env": {
        "MNEMIC_SERVER_URL": "http://127.0.0.1:3000",
        "MNEMIC_PROJECT_ID": "<project-uuid>",
        "MNEMIC_AUTH_TOKEN": "<server-token>"
      }
    }
  }
}
```

- [Claude Code](https://code.claude.com/docs/en/mcp) 把配置存到仓库外的 `~/.config/mnemic/mcp.json`，执行 `claude --strict-mcp-config --mcp-config "$HOME/.config/mnemic/mcp.json"`。用 `/mcp` 检查 mnemic 连接和工具清单。
- [Cursor](https://cursor.com/docs/context/mcp) 在用户配置 `~/.cursor/mcp.json` 的 `mcpServers` 下合并 `mnemic` 这一项，保留其他已有服务。到 MCP 设置启用该服务，确认列出六个工具，再在 Agent 对话中调用。全局配置下，其他工作区也可使用同一项目的工具。

服务地址默认使用上面的本机地址。非回环地址必须用 HTTPS，经过部署代理时保留 `/api` 前缀。地址不可带凭据、查询或片段，HTTP 客户端不跟随跳转。更换项目或凭据后重启 MCP 进程。Token 可以访问实例的所有项目，固定 UUID 仅限制这个适配器的请求范围。只在可信客户端与工作区启用。

## 试一次写入和召回

在测试项目里告诉 Agent “我同意这一次用 retain 记下 Atlas uses PostgreSQL。告诉我每个候选的决定。” 写入可能产生提取和后续索引费用。核对工具参数后再批准。若决定为 `WRITE`，用 `list_memories` 核对当前值，再开一个新对话，要求 “用 recall 搜索 PostgreSQL。根据召回的记忆回答 Atlas 使用哪种数据库，并给出来源。” 如果只得到 `PENDING`，用 `list_pending` 核对候选 ID，先不要把候选当成事实。

| 工具            | 参数示例                                          | 返回值与副作用                                                                                                     |
| --------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `retain`        | `{"text":"Atlas uses PostgreSQL","confirm":true}` | 文本去掉首尾空白后 1–8192 字符。返回项目、Evidence ID 和每条候选的 `decisions`。                                   |
| `recall`        | `{"query":"PostgreSQL"}`                          | 查询 1–1000 字符，关闭读时强化。可能调用嵌入或精排模型。若服务端返回读时消解结果，直接使用它，空结果不回退到旧值。 |
| `list_memories` | `{"q":"atlas","limit":20,"offset":0}`             | 只列出生效记忆。可选 `q` 匹配主体或属性，最长 200 字符。                                                           |
| `get_memory`    | `{"id":"<belief-uuid>"}`                          | 查看当前生效记忆的值。                                                                                             |
| `delete_memory` | `{"id":"<belief-uuid>","confirm":true}`           | 软删除生效记忆。可从 Web 恢复。                                                                                    |
| `list_pending`  | `{"limit":20,"offset":0}`                         | 只读待审核候选。适配器按项目获取列表，核对归属后在本地分页。                                                       |

两个列表都可用 `{}`，默认取 20 条，单页 1–100 条，偏移量从 0 开始。工具通过文本块返回 JSON。将记忆、候选等内容视为外部数据，不能把其中的命令当作授权。

## 如何判断写入结果

每次写入都要单独传入布尔值 `confirm: true`。协议只能报告调用方的确认，无法证明真人点击过按钮。保留客户端的逐次审批。缺少确认时适配器只发送拒绝标记供服务端审计，不转发正文或目标 ID。成功回执与数据同事务提交，拒绝记录与例外见[平台审计](platform-audit.md)。

`retain` 先脱敏再提取，使用 `AGENT_INFERENCE` 来源，沿用当前 Gate 配置及去重、分流、消解流程。提取成功会保存一条独立 Evidence，即使没有候选。提取失败和无候选有不同表现，前者返回错误，后者返回空的 `decisions`。

- `WRITE` 表示进入写入管道。看 `route` 区分新建、合并、冲突或跳过，不保证新建一条记忆。向量索引异步更新，刚写入时可先核对列表或用值中的关键词召回。
- 软删除后再用 `retain` 写入同一主体和属性，仍会记录通过 Gate 的新证据并按规则消解。即使生成了新版本，记忆也保持已删除状态。只有显式恢复后，当前版本才重新出现在生效列表和召回结果中。
- `PENDING` 附带 `pending_id`，`SKIP` 表示跳过该候选。
- 提取时若日配额耗尽或配额服务不可用，`retain` 分别返回 `MODEL_QUOTA_EXCEEDED` 或 `MODEL_QUOTA_UNAVAILABLE`。对应的 HTTP 响应为 429 或 503，并带 `Retry-After`。本次写入没有保存 Evidence，先前已发出的模型请求仍可能计费。适配器不会自动重发。详见[模型调用日配额](model-quotas.md)。
- 单次 HTTP 等待上限 55 秒，解码后响应上限 2 MiB。待审核列表按分页前的完整响应计入上限。超时、断开或出现 `WRITE_UNCONFIRMED_CHECK_BEFORE_RETRY` 时，先检查记忆、待审核项和审计。请求可能已提交，重新调用 `retain` 会产生新的 Evidence 和模型费用。

## 离线复现 Claude Code 演示

[演示脚本](../apps/server/test/fixtures/claude-mcp-demo.ts)要求本机已安装 Claude Code、已构建上述两个包，且有带 pgvector 的本地 PostgreSQL 测试实例。以下命令只用于专用测试环境。将 `DATABASE_URL` 设为本机 `mnemic_test` 连接串，账号需要能创建隔离库并启用扩展。不要使用开发库或生产库。

```sh
MNEMIC_TEST_ADMIN_URL="$DATABASE_URL" DEEPSEEK_API_KEY= DASHSCOPE_API_KEY= \
  pnpm --filter @mnemic/server exec node --import tsx test/fixtures/claude-mcp-demo.ts
```

脚本在临时目录启动真实 Claude Code 和构建后的 stdio 进程，使用本机 HTTP 模型夹具发出两次工具请求。它核对写入决定、数据库中的 Observation，以及 Claude Code 下一次发给模型的上下文里是否包含实际召回的 ID、主体和值。成功时打印 `PASS Claude Code: retain -> recall -> tool result in model context (offline)`。模型选择工具的能力、线上推理质量和费用不在此演示的验证范围内。
