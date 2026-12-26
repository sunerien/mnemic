# 项目技能（#29）

## 试用仓库示例

从仓库根目录执行 `pnpm cli chat --project <项目UUID> --root "$PWD"`。进入已连接会话，先输入 `/skills` 查看清单。检查每个文件的正文和工具列表，确认可发送给模型后再启用。普通聊天可能计费，列出和启停技能只访问本地。

```text
/skills on
生成周报。本周跑通了登录测试，下周计划补登出，暂时没有阻塞。
/tool
Write a README for Demo. Use pnpm install and pnpm test.
/tool
/skills off
```

1. [导师周报](../skills/tutor-weekly-report/SKILL.md) 命中关键词，要求按「本周完成」「当前问题」「下周计划」排列，不声明文件工具。
2. [README 草稿](../skills/readme/SKILL.md) 命中正则，要求按 Overview、Getting started、Tests 排列。只允许用户手动调用 `read_file` 和 `list_dir`，不会自动写入 README。

若要离线验证，在隔离测试库环境执行 `DEEPSEEK_API_KEY= DASHSCOPE_API_KEY= pnpm --filter @mnemic/server exec vitest run test/cli-files-pty.integration.test.ts`。测试用真实终端、HTTP、PostgreSQL 和离线模型替身，替身从当轮系统提示提取标题并流式返回。它验证传递、展示、工具拒绝与审计，不能证明真实模型必然遵循格式。

## 文件与匹配

在项目根创建 `skills/<name>/SKILL.md`。采用 Agent Skills 的目录、YAML 前置元数据及 Markdown 正文布局。这里只支持以下子集，`triggers` 是本项目扩展。

```markdown
---
name: release-note
description: Draft a short release note.
triggers:
  keywords: ["发布说明"]
  regex: ['^release\s+notes?\b']
allowed-tools: read_file list_dir
---

Summarize verified changes under Added, Changed and Fixed.
```

- `name` 与目录同名，最长 64 字符，只含小写英文字母、数字和分隔用的单个连字符。`description` 为单行说明，最长 512 字符。
- `keywords` 用不区分大小写的子串，`regex` 使用 JavaScript 正则的 `iu` 标志。两组至少一项，每组最多 8 项，每项最长 128 字符。仅匹配当前用户消息，不匹配文件正文、历史或模型回复。按目录名升序取首个命中，无语义推断，无权限合并。
- `allowed-tools` 支持空格分隔的名称或 YAML 列表，省略时没有工具。仅支持 [#26 文件工具](cli-file-tools.md)。拒绝重复或未知工具、未知字段、YAML 别名和格式错误。单文件最大 16 KiB，指令正文最大 8 KiB。扫描只读一层，最多 16 个技能目录，沿用文件工具的路径和目录项限制。
- `/skills on` 加载一份会话快照。再次执行可重新加载，解析失败保留原设置。已启用时 `/skills` 显示该快照。用户切换会话或输入 `/skills off` 时清空。匹配在单独的 Worker 内运行，等待上限 500 ms。超时或取消不会把同一消息改为普通消息自动发送。

## 数据与权限

激活的技能限制 `/tool` 的清单和执行，直到下一轮成功准备、关闭、重载或更换会话。未匹配时恢复原工具列表。声明的工具仍须满足项目路径、审批和审计规则。同步画像的 `/agents` 同时需要 `read_file` 和 `write_file`，每次变更仍须单次确认。模型输出不会触发命令。用户主动提交的 `@路径` 附件遵循独立的[文件引用规则](cli-file-references.md)。

JSON 和 SSE 请求的可选 `skill` 对象包含名称、指令和工具名，不发送目录清单、描述或触发规则。服务端只把经已知密钥模式脱敏的指令和工具名作为当轮格式偏好加入系统提示，单独记录脱敏计数。不会把技能当成 Evidence、历史消息或工具授权。模型回答仍按普通消息保存，回答可能复述指令，显式启用调试正文也会记录提示。仅启用已审查的可信内容，不要放入凭据。转义和脱敏无法保证识别所有秘密或阻止提示注入。

旧客户端可继续省略该字段。升级时先更新服务端，回退前关闭技能。没有技能市场、远程安装、签名验证或模型自动执行。
