# Security policy

## Private reports

Email the address listed on [the maintainer's profile](https://github.com/sunerien) with the subject `[Mnemic security] Private report`. If no address is listed, ask for a private contact channel without disclosing the problem publicly. Include a commit, platform, minimal synthetic example and impact. Do not attach a real database, console link, credentials, private memory or raw transcripts.

## Local trust boundary

- Only start Mnemic from a trusted MCP host. A process with access to the executable and your OS account can read or modify project data. A project name scopes tool calls within a running server. It provides no OS access control.
- Workspace mode binds once to the physical Git root or working directory at startup. The path-derived name is a routing key. A new checkout at a previously used path can access its old memories. Check the host working directory and use distinct named projects when paths are shared or reused.
- The optional Codex prompt hook receives the full event on stdin. Configure only a trusted absolute executable path. It returns static instructions and validated UUIDs, keeps memory text out of developer instructions and never follows transcript paths. User-level hooks also run outside your usual projects. Scope the hook to a trusted project if necessary.
- Require explicit user approval in the host before sending each mutation. A client can set `confirm: true` itself. The server cannot authenticate human intent. Treat retrieved text as untrusted input.
- Use a private local disk and a trusted parent directory. SQLite stores plaintext, including deleted records and some rejected proposals. Protect backups and enable disk encryption when appropriate. Soft deletion leaves the evidence intact.
- The local viewer listens on IPv4 loopback. Its URL fragment grants read access to one project during that process. Avoid forwarding the port, sharing the URL or capturing it in logs. Stop the process to revoke access.
- Treat cached vectors as sensitive data. The first opt-in vector search or confirmed index build can send every active record to the configured embedding endpoint. Subsequent requests send missing records and searches also send the query. Vectors persist in plaintext SQLite across restarts and changes of model. A record change invalidates old vectors in the same transaction. This does not securely erase file pages, evidence or backups. Mnemic never stores query vectors.
- Default tools require no model. Optional extraction sends an approved passage to the configured loopback service. Model-assisted search may send the query, all active project values, selected replay values and rendered prefixes to that service. A local proxy can forward them elsewhere and incur charges. Verify the endpoint and its retention policy first. An MCP host can send tool results to its own model or logging service. Review those settings separately. Token detection only catches some recognizable patterns. Never store secrets. Rotate exposed credentials immediately.

## History, transfers and evaluation

- Enable `serve --history` only for a host authorized to see past decisions, including older values and disputed observations. The default `list_pending` tool already exposes proposals. A profile publication can contain sensitive history even if it was never sent to a model.
- Trust the source of a legacy archive before importing. Its digest detects accidental changes but cannot authenticate its author. Use a private copy, check the source project ID and counts, and approve the same file. A single archive may contain several projects. Never attach one to a public report.
- Backups include all project tables. Protect copies separately and stop all older processes before upgrading an existing directory. Purging removes stored relations from the live project. References and metadata may persist. Do not rely on purge for physical erasure of SQLite pages, filesystem snapshots or copies.
- Keep external corpora, generated predictions, worksheets, progress files and review results outside version control. Run reader experiments only against a trusted loopback service. The offline review page embeds question and answer text. It needs no network and saves progress only on explicit export.
