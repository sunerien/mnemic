# Changelog

## Unreleased

### Local management

- Compare proposals against current evidence in the viewer. Accept or reject individual proposals in management sessions with a transactional freshness check.
- Correct, pin, unpin, soft-delete and restore memories after a project-specific preview. Check the reviewed version and affected proposals again inside the write transaction.
- Manage explicitly approved workspaces in a separate 15-minute browser session. Create, register, relocate or forget a project after reviewing its identity. Existing viewer links stay read-only.

### Capture controls

- Add project-specific manual, confirmed and draft modes. The default remains explicit confirmation. The opt-in draft queue revalidates local permission and requires separate review before publication.

### Decision previews

- Add read-only MCP `suggest_memory` and optional guarded `retain` arguments. Conflict previews cite the current evidence. Confirmed submissions use the existing local review flow and survive retries.

### Task hints

- Add opt-in Codex startup guidance and workspace-scoped `serve --task-hints`. Prompt matches carry current evidence IDs for verification with `get_memory`. Standard MCP tools and the command-only prompt hook keep their defaults.

### Project-local workspaces

- Require explicit initialization or migration for workspace mode. Keep named stores unchanged.
- Store SQLite memory in each project's private `.mnemic/` directory. Register moved projects locally and browse registered projects with `./start.sh --all`.

### Go and SQLite

- Ship one executable with a project-bound stdio MCP server, maintenance commands and an optional read-only viewer.
- Store explicit facts, evidence, revisions, conflict proposals, local audit events and a keyword index in per-project SQLite files.
- Require confirmation for writes, deletions, restoration and proposal review.

### Local long-term memory

- Add transactional SQLite v2 upgrades, typed observations, admission scoring, source authority, intent handling, conflict traces and read-only replay with independent valid-time and recording-time cutoffs.
- Add opt-in hybrid ranking and local inference adapters for extraction, vectors, scoring and prefix token budgets. Default tools remain offline.
- Add per-project SQLite v3 vector storage, incremental embedding batches, exact cosine retrieval, configurable similarity cutoffs and local `index` and `index-status` commands.
- Compare keyword, semantic and hybrid recall against positive and unanswerable synthetic queries with optional local inference.
- Add frozen policy comparisons, durable history experiments and an offline LongMemEval judgment counter.

### Memory lifecycle and research

- Upgrade earlier Go stores to v4. Add evidence timelines, confidence and salience updates, typed JSON, entity labels, event receipts, predecessor lookup, optional history tools and explicit retrieval traces.
- Show the latest project profile and active decision timelines in the read-only viewer. Include evidence sources and both observation times.
- Compile selected evidence into revisioned project profiles. Preview and confirm proposal expiry and corroboration. Add verified snapshots, audit inspection and permanent purge after soft deletion.
- Import a selected project from a trusted version-one JSONL export into a fresh SQLite project. Keep source references, late evidence and the original aggregate count.
- Reproduce the structured-value comparisons, six-method benchmark, ten ablations and 500-session study with Go fixtures. Add LongMemEval Oracle retrieval, optional local answer generation, standalone blind review and rechecking of existing judgments.

### Compatibility

Back up existing Go project directories before opening them with the new executable. Initialization and ordinary reads both trigger the transactional v4 upgrade. Roll back with the prior executable and an untouched copy. Access to the earlier service requires its separate backup. The local edition does not connect to PostgreSQL or restore HTTP clients, provider settings or chat history. Update MCP launch commands and rediscover tools. Read the [upgrade procedure](README.md#data-and-upgrades) before migrating.
