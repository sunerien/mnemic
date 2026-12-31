<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/mnemic-dark.svg">
    <img src="assets/mnemic.svg" width="106" height="106" alt="Mnemic">
  </picture>
</p>
<h1 align="center">Mnemic</h1>
<p align="center"><strong>A local-first long-term memory engine for AI agents.</strong></p>
<p align="center">
  <a href="https://github.com/sunerien/mnemic/actions/workflows/ci.yml"><img src="https://github.com/sunerien/mnemic/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="go.mod"><img src="https://img.shields.io/badge/Go-1.25%2B-007FA4?logo=go&amp;logoColor=white" alt="Go 1.25+"></a>
  <a href="internal/tools"><img src="https://img.shields.io/badge/MCP-stdio-2558ca" alt="MCP stdio"></a>
  <a href="internal/memory/schema.sql"><img src="https://img.shields.io/badge/SQLite-FTS5-12608a?logo=sqlite" alt="SQLite FTS5"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-087F72" alt="Apache 2.0"></a>
</p>
<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

[Quickstart](#quickstart) · [Architecture](#architecture) · [Decision history](#decision-history) · [Evaluation](#evaluation) · [Codex and MCP](#codex-and-mcp) · [Local models](#optional-local-models) · [Data and upgrades](#data-and-upgrades)

**Where does Atlas store sessions?** In January, the answer was SQLite. In March, the team moved to Redis. In April, an agent finds a setup guide that still says SQLite. Which answer should it use for a new feature? Which one should it investigate for a bug from February?

Mnemic keeps a project's decisions across sessions, records the evidence behind each change and lets you replay what applied on a given date. An agent can look up **Redis today**, recover **SQLite for February** and show why the April guide didn't overturn the migration.

Mnemic ships as one Go binary and stores each project's memory in a local SQLite file. You can run the example offline after building, without a model, an API key or a database server. Agents access the same memory through MCP. Connecting alone never imports chats or scans your repository.

## Quickstart

### Open the local viewer

On macOS or desktop Linux, run this from the repository root with Bash and Go 1.25+ installed. The first build downloads Go modules. [Back up older projects](#data-and-upgrades) before opening them.

```sh
./start.sh
```

The script builds `bin/mnemic`, creates or reopens the local `demo` project and opens its read-only viewer in your browser. A new project starts empty. Use `./start.sh atlas` to view the project from the example below. Run it again to reuse the same data.

To switch between registered projects in one window, run `./start.sh --all` after [registering your workspaces](#use-memory-across-workspaces). Keep this link private. It grants access to the paths and memories of all registered workspaces.

If the browser stays closed, open the full private link printed in the terminal. Anyone with the link and local access can read the project while the viewer runs. Press Ctrl+C to stop it. For a manual launch without a browser, run `./bin/mnemic web --project demo` after initialization.

### Try the CLI

Build with Go 1.25 or later. The first build downloads Go modules. If you already have a checkout, start with `go build` in the repository root. If you have the binary, run only `init` using its actual path.

The examples write synthetic data to a local **plaintext** database. Use a fresh project for this walkthrough. If `atlas` already exists, choose another name throughout. For older databases, read [Data and upgrades](#data-and-upgrades) before opening them.

```sh
git clone https://github.com/sunerien/mnemic.git
cd mnemic
CGO_ENABLED=0 go build -trimpath -o bin/mnemic ./cmd/mnemic
./bin/mnemic init --project atlas
```

Project names start with a lowercase ASCII letter or digit and contain up to 64 characters including `.`, `_` and `-`. Running `init` again reopens the same project. Other commands in named project mode refuse to create a missing project.

### Record a decision

Use `storage` as a stable key for the session store. Send the value over stdin. The second command opens the project in a new process.

```sh
printf '%s' 'SQLite' | ./bin/mnemic observe --project atlas --key storage \
  --kind decision --source PROJECT_FILE --valid-at 2025-01-10T00:00:00Z --confirm
./bin/mnemic recall --project atlas --query storage
```

Look for `"route":"create"` in the receipt and `"current_value":"SQLite"` in the recall result. Keep the first memory's `id` for the timeline below.

### Record a change and a conflicting report

A second project file confirms the choice. The maintainer then explicitly moves sessions to Redis. Finally, import the conflicting claim from the April guide. Here you supply the source and intent for each observation.

```sh
printf '%s' 'SQLite' | ./bin/mnemic observe --project atlas --key storage \
  --kind decision --source PROJECT_FILE --valid-at 2025-02-15T00:00:00Z --confirm
printf '%s' 'Redis' | ./bin/mnemic observe --project atlas --key storage \
  --kind decision --source USER_EXPLICIT --intent UPDATE --valid-at 2025-03-20T00:00:00Z --confirm
printf '%s' 'SQLite' | ./bin/mnemic observe --project atlas --key storage \
  --kind decision --source DOCUMENT --intent UPDATE --valid-at 2025-04-01T00:00:00Z --confirm
```

| Effective date | Evidence | Receipt route | Value after the write |
| --- | --- | --- | --- |
| Jan 10 | Project file specifies SQLite | `create` | SQLite |
| Feb 15 | Another file agrees | `strengthen` | SQLite |
| Mar 20 | Maintainer switches to Redis | `supersede` | Redis |
| Apr 1 | Guide still says SQLite | `weaken` | Redis |

## Architecture

One Go binary provides four entry points. Each entry point resolves the project before opening its SQLite file. A decision saved from the CLI is available to the next agent session even when the web viewer is closed.

[Writes and review](#how-memory-changes) · [Retrieval and replay](#search-and-inspection) · [Workspace registration](#use-memory-across-workspaces) · [Local models](#optional-local-models)

```mermaid
flowchart TB
    mcp["Agent · MCP over stdio<br/>internal/tools"] --> bind
    cli["Terminal · CLI<br/>cmd/mnemic"] --> bind
    web["Web viewer · opt-in management<br/>internal/console"] --> bind
    hook["Codex prompt hook<br/>Read-only hints"] --->|--workspace| ws
    bind["Project selection"]
    bind --> named["--project atlas<br/>Look up by name"]
    bind --> ws["internal/workspace<br/>Check projects.json"]
    named --> home["User data directory<br/>project-atlas.db"]
    ws --> local["Workspace root<br/>.mnemic/memory.db"]
    home --> store
    local --> store
    store["internal/memory · Store<br/>One project per store"]
    store --> ingest["Write and review<br/>Admission and resolution"]
    store --> find["Recall and replay<br/>internal/retrieval"]
    store --> view["Inspect<br/>Timeline and profiles"]
    ingest --> db
    find --> db
    view --> db
    db[("Project SQLite file<br/>Evidence and versions<br/>FTS5 and vector cache")]
    store -.-> models["Optional local models<br/>internal/provider"]
    classDef core fill:#174ea6,stroke:#407bdb,color:#fff,stroke-width:2px
    classDef data fill:#0f6463,stroke:#27918d,color:#fff
    class bind,store core
    class db data
    classDef opt stroke-dasharray:5 4
    class models,hook opt
```

**Project boundary.** Named projects live in the user data directory. In workspace mode, [internal/workspace](internal/workspace) checks the path, filesystem identities and project UUID against `projects.json` outside the checkout. The registry locates and verifies stores. Memory stays in the project.

**Access.** The [MCP server](internal/tools) binds to one project at startup. Tool arguments cannot switch databases. The [Codex hook](cmd/mnemic/codex.go) returns fixed guidance and matching IDs, so the agent must request the text separately. The [viewer](internal/console) can switch registered workspaces with `web --all`, opening the selected store read-only.

### How SQLite represents a decision

The Atlas walkthrough produces **four pieces of evidence and two published revisions**. A row in `records` holds the topic and current revision. Each row in `versions` points to immutable `evidence` by ID. The `current_memory` view follows these links to read the current text.

| Query | Atlas result | Source |
| --- | --- | --- |
| Current value | Redis, revision 2 | `records → versions → evidence` |
| Version history | SQLite in January and Redis in March | The two publications in `versions` |
| Decision timeline | Also includes February's corroboration and April's conflict | `observations` records source, intent and both timestamps. `decision_trace` records which evidence prevailed at each step. |
| Replay through February | SQLite, citing January's evidence | [Replay](internal/memory/replay.go) filters by time and reapplies the resolution policy. The current revision stays at 2. |

## Decision history

Run the same query twice, first with all available evidence and then with a February cutoff.

```sh
./bin/mnemic recall --project atlas --query storage --hybrid --replay
./bin/mnemic recall --project atlas --query storage --hybrid --replay \
  --valid-at 2025-02-28T00:00:00Z
```

Compare `memories[0]` in the two results. The `id` stays the same. The `current_value` changes from **Redis** to **SQLite**, and the `evidence_id` points to the source of each answer. Replay leaves the stored decision intact.

To see why the more recent document lost, replace `MEMORY_ID` with the `id` from recall.

```sh
./bin/mnemic timeline --project atlas --id MEMORY_ID
./bin/mnemic replay --project atlas --id MEMORY_ID --without-authority
```

The April entry shows `weaken` with reason `authority`. An explicit user update outranks a document. The second command runs a read-only comparison with source priority disabled. Now April wins on time and `selected.value` is SQLite.

**Two clocks matter when evidence arrives late.** `--valid-at` asks what applied by a date. `--known-at` asks what Mnemic had recorded by then. If you enter these events today, a February 2025 knowledge cutoff finds none of them. Both bounds are inclusive RFC 3339 timestamps.

Hybrid replay starts from **currently active** search hits. Search for the stable key `storage`, since an old value may no longer match. Replayed results cite evidence without a version number. Replay rejects histories above 200 observations, 16 KiB per serialized value or 64 KiB in total.

## How memory changes

Use `retain` when an agent asks to save a fact. Use `observe` locally when you can identify the source, intent and effective date. These paths handle conflicts differently.

```mermaid
flowchart TB
    fact["retain<br/>Approved fact"] --> explicit["Compare key and value"]
    event["observe<br/>Source and intent"] --> gate
    extract["extract<br/>Optional local model"] -->|inference| gate
    gate["Evaluate evidence<br/>Admission and resolution"]
    explicit -->|new or repeated| logged
    explicit -->|conflict| pending
    gate -->|PENDING| pending
    gate -->|WRITE| logged
    gate -->|SKIP| skipped["Skip candidate"]
    pending["CLI review<br/>Check for changes"]
    pending -->|accept| logged
    pending -->|reject| rejected["Leave unpublished"]
    logged["Record evidence<br/>and decision"]
    logged -->|strengthen · weaken · ignore| keep["Keep current revision"]
    logged -->|create · extend · supersede · retract| publish["Publish a revision<br/>Refresh the search index"]
    classDef core fill:#174ea6,stroke:#407bdb,color:#fff,stroke-width:2px
    classDef data fill:#0f6463,stroke:#27918d,color:#fff
    class gate,pending core
    class logged,publish data
    classDef opt stroke-dasharray:5 4
    class extract opt
```

The [write transaction](internal/memory/observation.go) commits evidence, decision history, any revision and index changes, and the audit entry together. Pending proposals stay out of current recall. When accepting a change to an existing memory, the [review transaction](internal/memory/write.go) checks the base revision so a stale proposal cannot overwrite a later correction.

The local operator assigns source and intent. The gate scores importance, confidence, novelty, expected utility and specificity. A low-confidence candidate may be dropped or held for review. A conflicting `ASSERT` cannot overturn an established decision. `UPDATE` and `CORRECT` go through authority and time comparisons. Only user sources can retract. A first proposal has no memory ID until accepted. See [the evaluation guide](evaluation/README.md) for policy details and reproducible checks.

### Review a proposed change

A `retain` call stores one explicit fact of up to 8,192 characters. A key of up to 128 characters groups revisions of the same topic. Keys are trimmed and lowercased. Repeating identical trimmed text under the same key appends evidence. Unkeyed facts deduplicate by exact trimmed text.

```sh
printf '%s' 'Atlas uses UTC for timestamps.' | ./bin/mnemic retain --project atlas --key timezone --confirm
./bin/mnemic recall --project atlas --query UTC
./bin/mnemic list --project atlas
```

Expect a `WRITE` receipt followed by `"abstained":false` and a memory whose `current_value` contains the decision. No agent or provider is needed for this test.

Submitting a different value under the same key creates a pending proposal. The current fact remains searchable while you decide.

```sh
printf '%s' 'Atlas uses local time.' | ./bin/mnemic retain --project atlas --key timezone --confirm
./bin/mnemic pending --project atlas
```

Substitute the proposal ID (`id`) for `PROPOSAL_ID` and the corresponding `record_id` for `MEMORY_ID`. To decline the change use `--reject` in place of `--accept`. An approval based on an outdated revision fails. Reject that proposal and submit a fresh one if needed.

```sh
./bin/mnemic review --project atlas --id PROPOSAL_ID --accept --confirm
./bin/mnemic history --project atlas --id MEMORY_ID
./bin/mnemic delete --project atlas --id MEMORY_ID --confirm
./bin/mnemic list --project atlas --deleted
./bin/mnemic restore --project atlas --id MEMORY_ID --confirm
```

History shows up to 100 accepted revisions, newest first. Deleted records stay on disk. Only an explicit restore puts them back in search.

## Search and inspection

SQLite FTS5 ranks keyword matches against active keys and text. Recall uses up to 32 distinct terms, splits Han runs into overlapping pairs, supports single Han characters and joins terms with OR. The default path runs no embedding or language model. For exact fragments use `list --q`. Check the underlying record before acting on a match.

Run `./bin/mnemic web --project atlas` to print a private loopback URL. Open the full link to browse records, proposals, versions, the decision timeline for each active memory and the latest published project profile. The viewer currently uses Chinese labels. Refreshing clears access, so reopen the original link. Stop the viewer with Ctrl+C. This link cannot change a record. See `./bin/mnemic --help` for all commands.

Hybrid mode (`--hybrid`) combines FTS5, topics and entity labels using reciprocal rank fusion. Optional flags include `--decay` and `--weights '{"keyword":0.7,"entity":0.3}'`. Only the CLI can explicitly reinforce selected evidence with `recall --hybrid --reinforce --confirm`. This is incompatible with decay and replay.

### Inspect a local recall

Open **召回分析** in a viewer or management session. Enter a query to run the same offline ranking as `recall --hybrid`. Each result shows its current evidence ID, keyword and entity contributions and a link to the decision timeline. The inspector explains empty results and the top-five cutoff. Decay starts off. Switch on the simulation to see the age, half-life and effect on each score. The inspector runs without models, replay, reinforcement or trace writes. Switching projects clears the query and results.

The counters show visible active and deleted records and the current review queue. A conflict is a pending proposal against an active record, so multiple proposals can count for one topic. Storage is allocated SQLite pages including free pages, excluding journals and backups. Recall frequency uses up to the 100 most recently recorded requests in this project, including abstentions. A result counts only when the returned record and evidence IDs both match. The displayed interval runs from the first sample to the last. Missing or unreadable samples show as unavailable. Untraced traffic is outside this measure.

### Let progress notes age faster than constraints

Use `observe --kind constraint` for an engineering requirement. By default its salience halves in 365 days. Decisions and experiences take 90 days, preferences 30 and progress notes 7. Ordinary facts and older untyped records keep their baseline. Mnemic leaves historical evidence intact.

```sh
./bin/mnemic retention --project research
./bin/mnemic retention --project research --days 180,60,14,3 --confirm
./bin/mnemic recall --project research --query 'local store' --hybrid --decay
./bin/mnemic retention --project research --reset --confirm
```

**衰减策略** shows saved and default settings. A management session can preview and confirm changes. Use whole days from 1 to 36,500 with constraint ≥ decision > preference > progress. Saving sets the policy for subsequent requests in that project. It takes effect only with `--hybrid --decay` on `recall` or `serve`. A temporary `--half-lives 90,30,7` overrides the last three values under the same ordering rule.

The clock starts at creation or the latest recorded confirmation. A profile pin keeps a matching record at full salience. It cannot bring back a deleted or retracted record. The optional `--min-salience` floor drops scores strictly below it. A confirmed trace records the policy revision and periods, the count below the floor, and ranking inputs for returned hits. Resetting the periods leaves pins and evidence untouched. Import any legacy archive into a fresh project before changing settings.

### Trace a decision across topics

Use `get` to verify both current records in the same project. Replace the placeholders with their record and evidence IDs and use the returned link ID for removal.

```sh
./bin/mnemic link --workspace --id DECISION --evidence-id DECISION_EVIDENCE \
  --relation depends_on --target CONSTRAINT --target-evidence CONSTRAINT_EVIDENCE --confirm
./bin/mnemic links --workspace --id DECISION --depth 2 --limit 10
./bin/mnemic recall --workspace --query storage --hybrid --links
./bin/mnemic unlink --workspace --id LINK_ID --confirm
```

Read the relation from source to target. A decision `depends_on` a constraint, an incident `causes` a change, or a new policy `supersedes` an old one. These explicit statements never retire a record. The cycle check follows prerequisites, reversing `causes`, and refuses to exceed 4,096 reachable records.

`links` walks both directions, nearest first, with up to three hops, 50 results and 512 candidate rows. Check `truncated` for partial results. Each link cites the evidence approved at creation and the resolved versions, so a correction remains visible. Add `--known-at RFC3339` to inspect a past publication between creation (inclusive) and unlink (exclusive). Both endpoints must still be active. Deleting a record hides incident links, restoring brings them back and purging erases them. Hybrid CLI recall can show up to 20 direct links alongside current hits. It never injects related text and cannot combine `--links` with replay.

### How hybrid recall selects evidence

[Search](internal/memory/search.go) finds active memories before replay. Searching for `storage` can find the current Redis decision and then recover SQLite with a February cutoff. Searching for the old value `SQLite` alone can miss the record before replay starts.

```mermaid
flowchart TB
    query["Query active memories"]
    query -->|default| simple["FTS5<br/>Up to 5 matches"]
    query -->|--hybrid| hybrid["Collect candidates"]
    hybrid --> lex["FTS5 keywords"]
    hybrid --> ent["Topics and entities"]
    hybrid -.-> vec["Vector similarity"]
    lex --> fuse
    ent --> fuse
    vec --> fuse
    fuse["RRF or weighted fusion<br/>Optional decay · top 20"]
    fuse -->|current| rank
    fuse -->|--replay| replay["Replay evidence<br/>--valid-at · --known-at"]
    replay --> rank["Optional reranking<br/>Keep up to 5"]
    rank --> pack["Optional token budget<br/>Recheck active evidence"]
    simple --> result
    pack --> result["Memories with evidence IDs<br/>or abstained = true"]
    classDef core fill:#174ea6,stroke:#407bdb,color:#fff,stroke-width:2px
    classDef data fill:#0f6463,stroke:#27918d,color:#fff
    class fuse,replay core
    class result data
    classDef opt stroke-dasharray:5 4
    class vec opt
```

[internal/retrieval](internal/retrieval) handles fusion and budget packing. Vector search, reranking and provider token counts each require the corresponding [local model capability](internal/provider). If replay finds no applicable evidence, the candidate drops out. Today's value never fills that gap.

### Fit task memory into a small window

```sh
./bin/mnemic recall --workspace --query storage --hybrid --context-policy task --token-budget 200
./bin/mnemic serve --workspace --hybrid --context-policy task --token-budget 200
```

Use `task` to choose up to five whole entries from at most 20 matches. It rewards relevance, durable types, recent evidence, pins and confirmed prerequisites or replacements. It skips exact duplicate prose and tries shorter entries after a budget miss. Use `prefix` for a control that stops at the first miss. See the [weights, limits and measured misses](evaluation/README.md#context-selection).

Both policies run offline. They estimate the **context field only** by rounding up its UTF-8 byte length divided by three, including JSON quoting, numbers and newlines. Other result fields and host prompts are outside the estimate. `[1]` cites `memories[0].evidence_id`. If nothing fits, expect `abstained: true`, zero tokens and no context. `selection` explains omissions with IDs and counts. Leave off `--context-policy` to keep ordinary recall or the existing tokenizer-backed `--models --token-budget` path.

### Structured evidence and project profiles

Keep using `retain` for plain facts. Use `observe` for trusted event streams. This example uses a separate project named `research`, with subject `Atlas` and key `persistence`. Retry the same event and inspect `duplicate` in its receipt. Reusing the UUID with different input fails. Assign a new UUID for a different observation.

```sh
./bin/mnemic init --project research
printf '%s' '{"engine":"SQLite","journal":"WAL"}' |
  ./bin/mnemic observe --project research --subject Atlas --key persistence \
    --source PROJECT_FILE --kind decision --entities '["local store","SQLite"]' \
    --event-id 01910000-1000-7000-8000-000000000089 --json --confirm
./bin/mnemic recall --project research --query 'local store' --hybrid --trace --confirm
./bin/mnemic traces --project research
```

JSON values remain encoded text with a `json` marker. The comparator understands objects and arrays. A trace stores retrieval settings, scores and IDs, omitting query and fact text. For hybrid searches, `--current-time` excludes future anchors before ranking. The CLI also accepts a fixed `--eligible-at` cutoff instead. Use `--replay --valid-at` to resolve past evidence. Add `--decay --min-salience 0.1` to suppress low-salience candidates without deleting evidence.

Substitute the record ID and current evidence ID from a regular lookup. Run the preview before confirming consolidation.

```sh
./bin/mnemic timeline --project research --id MEMORY_ID
./bin/mnemic lineage --project research --id MEMORY_ID --evidence-id EVIDENCE_ID --depth 2
./bin/mnemic profile-set --project research --id MEMORY_ID --include --confirm
./bin/mnemic consolidate --project research
./bin/mnemic consolidate --project research --confirm
./bin/mnemic profile --project research --markdown
./bin/mnemic profile-history --project research
```

Consolidation checks up to 100 actionable proposals per pass and publishes a revision only when the ordered references change. Repeat if `more` is true. Typed proposals can expire after seven days or contribute support for a newer, identical admitted value. Explicit conflicting `retain` proposals always require review. Use `profile-set --exclude` to remove a member. Profiles contain up to 128 selected records. The live view hides stale references. An explicit `profile --revision N` still checks current membership and visibility. Markdown goes to stdout. Mnemic never edits an agent's instructions.

## Evaluation

The [local results](evaluation/RESULTS.md) measure three different things. The first two rows use a deterministic reader on synthetic histories.

| Experiment | Observed result |
| --- | --- |
| 100 questions across 20 projects | The reader answered 80/100 correctly using only current values. Replaying the relevant history recovered the 20 dated answers, bringing the total to 100/100. |
| 20 streams of 500 sessions each | At session 500, the reader scored 30/60 using only current values. Including up to two earlier versions scored 60/60, tied with the vector baseline. |
| LongMemEval Oracle retrieval | Keyword and topic search found at least one annotated turn in the top five for 413/470 questions. Adding untrained binary features raised that to 430/470. |
| Local Qwen2.5 0.5B reader | With a 1,900-token budget, current-only Mnemic scored 33/100 exact answers. The top-one vector baseline scored 53/100. |

Oracle supplies relevant sessions in advance. The retrieval counts exclude 30 abstention questions and measure access to evidence. The generated Oracle answers have no independent quality score. See the [evaluation guide](evaluation/README.md) for reproduction commands, controls and limits.

## Codex and MCP

### Use memory across workspaces

To ask “Which database did we choose?” without naming a tool, run this once from the Mnemic checkout. Check `codex mcp list` first. If `mnemic` already exists, edit its `args` in place to preserve custom settings. Choose either this mode or the fixed project below.

```sh
CGO_ENABLED=0 go build -trimpath -o bin/mnemic ./cmd/mnemic
codex mcp add mnemic -- "$PWD/bin/mnemic" serve --workspace
```

Run `M="$PWD/bin/mnemic"` in the checkout above. In the same terminal, change into a trusted project root and run the commands below. **For an existing workspace, read the migration steps below first.**

```sh
"$M" init --workspace --confirm
"$M" projects
"$M" web --all --open
```

Add `--name "Atlas"` at initialization for a display name. The default is the folder name. The console shows paths to distinguish projects with the same name. Stop with Ctrl+C. For a link limited to this project use `"$M" web --workspace --open`.

Restart Codex and start a new session in your project. Mnemic asks the agent to check relevant decisions before project work and propose the exact key and text before saving a durable choice. The host decides whether to follow that guidance. Try “We've decided to use SQLite,” review and approve the proposed entry, then ask “Which database did we choose?” in another session. Review conflicts with `mnemic pending --workspace`.

Workspace mode supports macOS and Linux. The CLI, MCP server and prompt hook use the nearest Git root, including nested repositories and worktrees. Outside Git they reuse the nearest initialized ancestor or start at the working directory. A running MCP server stays bound to one project. Reconnect when switching repositories. Neither MCP nor the hook silently creates or trusts a store.

The project contains plaintext memory in `.mnemic/memory.db` and its UUID and optional name in `.mnemic/config.json`. An internal `.gitignore` prevents ordinary staging. Never force-add these files. Back up separately before running `git clean -fdx` or removing a worktree. The private `projects.json` in the user configuration directory under `mnemic` or in `MNEMIC_HOME` records identity, name, path, filesystem identifiers and capture settings. Keep it outside checkouts.

**Manage workspaces in the browser**

Viewer links stay read-only. From the exact project root, start a separate management session.

```sh
"$M" web --manage --root "$(pwd -P)" --confirm --open
```

Repeat `--root` for up to 32 trusted directories. This grants no access to arbitrary descendants. Select a directory, check its full path and name, then confirm creation, registration, a move or removal. Creation assigns a new ID. For an existing database compare its UUID. A move must preserve the directory and database identities and leave the old path absent. Copies, conflicting IDs or unsafe permissions require local investigation. Provide the old absolute path of a missing registration to forget it. Forgetting keeps the files and revokes local capture permission.

Keep the link private. One session lasts 15 minutes, shared by its tabs. Each confirmation expires after one minute or when you switch projects. Use the end button to revoke access or Ctrl+C to stop the process. After a lost response, check `"$M" projects` before trying again. See [access and recovery](SECURITY.md#local-management).

**Correct, pin or retire a memory**

With a management link, open an active record and choose **修正**. Compare the current and proposed values before confirming. A correction publishes new user evidence and keeps prior versions. JSON fields still require valid JSON. The structured key stays the same. Entity tags remain attached to the original evidence. If another tab edits the memory or changes its status, reload and review the new state before retrying.

- **置顶到画像** selects the record for the project profile, like `profile-set --include`. Run `"$M" consolidate --workspace --confirm` to publish changed selections. **取消置顶** immediately hides the reference. A pin bypasses optional decay. Evidence authority and visibility stay the same.
- **删除记忆** removes the record from recall, preserves history and rejects outstanding proposals. Review the affected count. **已删除 → 恢复记忆** requires separate confirmation. Restore keeps prior membership but does not recover proposals or cached vectors. Archived legacy rows remain unavailable for restoration. Permanent erasure is outside the console.

**Review one proposal at a time**

Open **待审核** to compare the current decision with each proposal. Evidence IDs, source, times and confidence are shown when recorded. A direct `retain` conflict has no gate score. In a management session, choose **采纳提案** or **拒绝提案** and check the effect. Acceptance publishes a user correction, creating the first version if the topic is still empty. Rejection leaves the current decision intact.

The console refuses acceptance after a version change, when a first proposal acquires a competing record or when a scored proposal passes its seven-day consolidation deadline. Review again after a conflict. The CLI retains its existing manual decision rules until consolidation removes expired items. Unscored direct conflicts do not age out. Viewer links allow comparison only.

**Back up a workspace or import a legacy export**

Grant either option from the terminal. Choose absolute paths under trusted directories outside the authorized workspaces and Mnemic home. A backup destination must be new. For import, prepare a private, single-link file (0600, at most 16 MiB) and replace `SOURCE_UUID` with its source project ID.

```sh
"$M" web --manage --root "$(pwd -P)" --confirm --open --backup-to "$HOME/atlas-snapshot"
# In a fresh, empty target workspace
"$M" web --manage --root "$(pwd -P)" --confirm --open \
  --import-from "$HOME/legacy.jsonl" --source-project SOURCE_UUID
```

- Choose **备份项目**. Check the workspace ID and destination. The snapshot includes the history, pending proposals and deleted records at confirmation time. Check the verification receipt and keep the plaintext copy private.
- Choose **预览旧版导入** for [v1 JSONL](#import-from-the-earlier-service). Check the source, export ID, destination and counts. Cancel without writing or approve the same bytes. A changed file, invalid export, conflicting topic or occupied target blocks the import. Restart the session to authorize a different file.
- **Rehearse recovery** on a separate copy. Replace `STORE` with the filename between `project-` and `.db` on the receipt. Choose a record and save its original ID, history and pending list before taking the backup. Compare the evidence IDs, versions and proposal IDs with these results. Keep the original workspace and backup intact.

```sh
REHEARSAL=$(mktemp -d)
cp "$HOME/atlas-snapshot/project-STORE.db" "$REHEARSAL/"
MNEMIC_HOME="$REHEARSAL" "$M" list --project STORE
MNEMIC_HOME="$REHEARSAL" "$M" history --project STORE --id MEMORY_ID
MNEMIC_HOME="$REHEARSAL" "$M" pending --project STORE
```

Never copy SQLite files over a live database. After an interrupted transfer, inspect the destination before retrying.

**Migration, moves and recovery**

1. Stop all processes using the project. From the original directory, run `"$M" migrate --workspace` and verify the legacy name, path and UUID in the preview. Replace `UUID` below with the actual ID.
2. Run `"$M" migrate --workspace --id UUID --confirm`. This preserves the original and verifies a backup in the private home before copying it into the workspace. Save the returned `backup` path and check `"$M" list --workspace`. After an interruption before publication, retry if the destination is absent. If the directory already exists but registration failed, verify it and use the next step.
3. After moving the whole project, verify its provenance and `.mnemic/config.json`. Run `"$M" register --workspace --id UUID --confirm` in the new root. A second copy is rejected while the original exists. To switch to the copy, first run `"$M" forget --id UUID --confirm` to remove only the old registration. Never trust a database from an unfamiliar checkout.
4. To roll back, stop the processes, save the current directory separately and forget the registration. Substitute the legacy name from the preview for `OLD_NAME`. Use `"$M" list --project OLD_NAME` to access the original or `MNEMIC_HOME="/path/to/backup" "$M" list --project OLD_NAME` to open the snapshot. Later edits are separate and do not merge back.

### Share a preference with selected workspaces

Personal recall starts off. For example, you might want dark colors everywhere except in a project with a required light palette. From an initialized workspace, first save a personal default, then explicitly allow this workspace to use **all** current and future personal defaults. Repeat only the enable step in other trusted workspaces. Reconnect MCP after enabling.

```sh
printf '%s\n' 'Use a dark palette' | "$M" preference-set --key palette --confirm
"$M" preferences --personal
"$M" preferences --workspace --enable --confirm
"$M" recall --workspace --query palette
"$M" preferences --workspace
```

A matching word in the topic can return up to five entries in `preferences.items`. An active project decision with the same trimmed, lowercase key wins (`project_override`), even if the project value missed the budget. Otherwise `personal_fallback` supplies the default. Top-level `memories` and `abstained` still describe the project. With an offline context policy, `preferences.context` uses only the remaining estimate. Personal defaults stay out of model-assisted search, historical queries, hooks, traces, project exports and backups.

Use the ID from `preferences --personal` to change a value with `preference-set --key palette --id OLD_ID --confirm` and stdin. Each correction returns a new ID. Run `preference-delete --id CURRENT_ID --confirm` to delete it everywhere, or `preferences --workspace --disable --confirm` to revoke just this workspace. The next recall checks consent again. The personal store is a private plaintext `personal.db` in Mnemic home outside checkouts. It holds up to 128 single-line defaults (128 characters per key, 512 per value). Only share information you trust the connected host to receive.

### Optional task hints in Codex

For a single trusted workspace, add `--task-hints` to the existing server arguments so they read `["serve", "--workspace", "--task-hints"]`. Leave the server working directory unset. If you override `MNEMIC_HOME`, pass the same location to the server with `env_vars = ["MNEMIC_HOME"]` and export it before starting Codex.

In the project's private `.codex/config.toml`, add these [hooks](https://developers.openai.com/codex/hooks/). Replace the example path with the trusted executable. Use only one `UserPromptSubmit` handler for Mnemic. Restart Codex and review both definitions in `/hooks` before trusting them.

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

- **Startup.** The command checks workspace registration and returns fixed guidance. It reads no transcript. If the host lacks `SessionStart`, omit that block. The prompt hook works independently once MCP is connected.
- **First relevant prompt.** Ask “Which store did we choose?” after saving a decision containing `store`. The host sends the prompt, working directory and session UUID to the local tool. It checks the directory against the server's startup directory and searches the first 1,000 trimmed characters using up to 32 distinct terms. Common question words and single characters are filtered. Matches are lexical and can miss synonyms. The full JSON arguments must fit in 64 KiB.
- **Verification.** The hook suggests up to three active `id` and `evidence_id` pairs. The agent can pass both to `get_memory`, which returns `NOT_FOUND` if the memory is no longer active or the evidence changed. No new match returns `{}`. Each server remembers only the last 128 session and evidence ID pairs in RAM. A new revision, session, eviction or server restart can make a hint appear again.
- **Privacy and removal.** Mnemic never saves prompts, calls a model from the hook or puts stored text in hook output. The host controls logging, whether to fetch the text and what reaches its model. To disable, remove the two blocks and `--task-hints`, then restart. Ordinary MCP use needs neither hook.

**Command-only alternative.** For hosts without `mcp_tool`, reuse the startup command under `UserPromptSubmit` instead of the MCP handler. This stateless command accepts events up to 256 KiB. It returns fixed guidance and up to five active memory IDs on each submission without deduplication or evidence pinning.

### Bind to one named project

Run `echo "$PWD/bin/mnemic"` in the repository root to get the absolute path. Use it for `command` in your Codex MCP configuration. Keep the same project name and OS account used for `init`.

```toml
[mcp_servers.mnemic]
command = "/absolute/path/to/mnemic/bin/mnemic"
args = ["serve", "--project", "atlas"]
```

Other stdio clients use the same command and argument array. The host starts `serve` on demand. Keep MCP stdout free of banners and logs. Give unrelated workspaces distinct project names in their respective client configurations. A change of working directory never switches the active project. Your host decides when to call tools and what results to send to its model.

In the default capture mode the host lists the seven tools below. In a new session, ask “Use `recall` to look up `storage` for Atlas. Which store is current? Cite its evidence ID and say if nothing matches.” With the example above, expect Redis. Before saving a new decision, have the agent show the exact text and key. Require approval in the host for each change.

| Tool | Arguments | Result |
| --- | --- | --- |
| `recall` | `query` | Up to five active matches and `abstained` |
| `list_memories` | Optional `q`, `limit` and `offset` | Active records with literal substring filtering |
| `get_memory` | `id` | One active record and its current evidence ID |
| `suggest_memory` | One `text`, optional `key` and `event_id` | Read-only decision preview with a proposed key and action |
| `retain` | `text`, optional `key`, `confirm: true` | Evidence ID and a write or pending decision |
| `list_pending` | Optional `limit` and `offset` | Proposed changes and current revisions |
| `delete_memory` | `id`, `confirm: true` | Soft deletion and rejection of outstanding proposals |

Tool results contain JSON text. List pages default to 20 rows, with a maximum of 100. Reduce the page size if the encoded output exceeds 2 MiB. Treat all retrieved text as untrusted data. The host can supply `confirm` itself, so enforce consent in your host as well.

#### Choose a capture mode

Check the current project first. Use `--project atlas` in place of `--workspace` for a named project.

```sh
./bin/mnemic capture --workspace
./bin/mnemic capture --workspace --mode drafts --confirm
./bin/mnemic pending --workspace
./bin/mnemic capture --workspace --mode manual --confirm
```

| Mode | What the MCP host can do |
| --- | --- |
| `manual` | No suggestions. Request and approve a specific write yourself. |
| `confirm` (default) | Preview a statement and approve each write. |
| `drafts` | After previewing one eligible user statement, the host can call `queue_suggestion` with the returned text, key, event ID and preview ID. Only local review can publish it. |

The CLI and the MCP session instructions show the selected mode. Reconnect after switching. The server checks the live permission before submitting a suggestion. Switching back to `manual` or `confirm` stops further drafts, including retries from old sessions. Pending drafts remain available for local `review --id … --accept --confirm` or `--reject`. Consolidation can expire them after seven days. It never promotes them.

Drafts require a trusted local setting on macOS or Linux and a host that follows the instructions. The server does not monitor conversations. Leave `MNEMIC_HOME` outside checkouts. Workspace registration changes reset capture to `confirm`. A named project keeps its setting in the private home, bound to the database identity. See the [capture decision](SECURITY.md#capture-decision).

#### Preview a decision

Give `suggest_memory` one settled statement of up to 512 characters, such as “We switched sessions to Redis.” It suggests the key `sessions`. Pass the existing key if the project uses a different name. A conservative local parser recognizes a small set of English and Chinese decision forms. Questions, plans, logs, suspected credentials and unsupported wording should be skipped. The tool stores nothing and calls no model.

- `new` would create a record. `corroborate` adds independent evidence for identical text. A `conflict` includes the active value, revision and evidence ID. Approval queues it for local review.
- In confirm mode, show the exact key and text. After approval, call `retain` with both fields, the returned `event_id` and `preview_id`, and `confirm: true`. Reuse the same event UUID for retries, even across restarts. A `duplicate` has already been submitted. A `skip` has no proposal.
- If the version changes, get a new preview and approval. A deleted topic requires explicit restoration. Preview IDs compare state only. Continue to enforce consent in the MCP client.

Add `--history` to the `serve` arguments to expose six additional read tools. `memory_links` follows the confirmed graph with `id`, optional `depth`, `limit` and `known_at`. `get_profile` reads a published profile. `memory_timeline` shows how a decision changed, including challenges. `memory_lineage` takes `id`, the current `evidence_id` and `depth` (1 or 2) and follows published predecessors. `replay_memory` resolves one record by ID. `recall_at` requires a query and at least one of `valid_at` and `known_at`. These tools can expose earlier values of active records. Leave the flag off when the host should see current values only.

To use hybrid ranking and replay for ordinary `recall` calls, launch with `serve --project atlas --hybrid --replay`. Add `--history` separately for explicit date cutoffs.

### Troubleshooting

- **No tools appear.** Check that `command` is an absolute path to the binary. Run `./bin/mnemic list --project atlas` under the host's OS account and check that it can open the project.
- **Recall returns `"abstained":true`.** Check the project name and `MNEMIC_HOME` in both processes. Try the stable key and inspect `pending` if a proposed change is missing.
- **The agent only sees current values.** Add `--history` to the argument array, restart the server through the host and ask it to call `recall_at` with `query` set to `storage` and `valid_at` set to `2025-02-28T00:00:00Z`.

## Optional local models

These examples use the `research` project from the [structured evidence example](#structured-evidence-and-project-profiles). They assume a trusted local service implementing the [model contracts](evaluation/README.md#local-model-contracts). Replace the example model names and omit unused capabilities.

```sh
export MNEMIC_LOCAL_MODELS='{"base":"http://127.0.0.1:8000","extract":"local-chat","embed":"local-embedding","rerank":"local-ranker","tokenizer":"local-chat"}'
printf '%s' 'Build the frontend with Vite.' | ./bin/mnemic extract --project research --confirm
./bin/mnemic recall --project research --query frontend --hybrid --models --token-budget 512
```

MCP hosts can opt into `serve --extract` for an additional tool (`text` and `confirm: true`) or `serve --hybrid --models` for model-assisted search. Extraction handles one approved passage and can store at most one agent inference. No background ingestion runs. Review [the data boundary](SECURITY.md) before enabling model access.

### Persistent semantic search

For an embedding-only setup, replace the address and model below with those of a trusted local service.

```sh
export MNEMIC_LOCAL_MODELS='{"base":"http://127.0.0.1:8000","embed":"local-embedding","embed_revision":"v1","min_cosine":0.3}'
./bin/mnemic index-status --project research
./bin/mnemic index --project research --confirm
./bin/mnemic recall --project research --query 'database choice' --hybrid --models
```

`index-status` reports counts without contacting the model. Prebuilding with `index` is optional. The first vector search sends **all missing active records** to the local embedding service, up to 32 records and 64 KiB of document text per batch. With a complete index, a nonempty project sends only the query for embedding. A failed batch stops the search. Run the same command again to resume. Corrections, retractions and soft deletion invalidate cached vectors immediately.

Each project keeps normalized vectors in SQLite, separated by endpoint, model and optional revision. Change `embed_revision` when replacing weights under the same name. A dimension mismatch stops retrieval. Changing `min_cosine` (above 0 and at most 1, default 0.3) reuses the index. The cutoff applies only to vector matches. See [retrieval experiments](evaluation/README.md#retrieval-comparison) for the recall and abstention trade-off.

## Data and upgrades

**Before opening a Go project with schema v1 through v5**, stop every process using it and copy its entire private directory. A writable open upgrades the database to schema v6 in a transaction. This includes CLI reads that open a writable store. A read-only workspace viewer can still open v4 and v5, with default half-lives on v4. Roll back with the old binary and the untouched copy. Published v1 versions use recording time for both clocks. Earlier scores and unversioned duplicates may be unavailable. Reconstructed decision rows are marked `pre-v4`.

- `init --project NAME` prints the storage directory and stable project UUID. The default is `mnemic` under Go's user configuration directory. On macOS this is `~/Library/Application Support/mnemic`. Set `MNEMIC_HOME` to the same dedicated absolute directory for the CLI and MCP host to override it.
- Each named project uses `project-<name>.db`. Keep directories private (0700) and files private (0600). SQLite data, exports and backups are plaintext. See [security](SECURITY.md).
- For a current project, `./bin/mnemic backup --project research --to "$HOME/research-snapshot" --confirm` verifies a standalone copy and requires a new directory under an existing trusted parent. Inspect the copy with `MNEMIC_HOME="$HOME/research-snapshot" ./bin/mnemic list --project research`. `audit --project research` shows operation metadata.
- `purge --id MEMORY_ID --project research --confirm` permanently removes a soft-deleted record and its evidence graph. Old backups, disk remnants and ID-only references may survive. Prefer soft deletion when recovery matters.

### Import from the earlier service

Use a **trusted** `mnemic-memory-jsonl` v1 export. Choose one source project by UUID and a fresh, initialized destination. The first import command previews the counts. Confirm separately after checking them. Try the [synthetic export](internal/legacy/testdata/example.jsonl) once in a disposable project.

```sh
./bin/mnemic init --project migrated-demo
./bin/mnemic import-legacy --project migrated-demo \
  --source-project 01910000-1000-7000-8000-000000000001 < internal/legacy/testdata/example.jsonl
./bin/mnemic import-legacy --project migrated-demo \
  --source-project 01910000-1000-7000-8000-000000000001 --confirm < internal/legacy/testdata/example.jsonl
./bin/mnemic timeline --project migrated-demo --id 01910000-1000-7000-8000-000000000020
```

The sample has one active, one deleted and one archived record, four published versions, one late branch and one excluded observation. The importer validates the checksum and references before committing. It keeps linked memory evidence and source IDs. It excludes unlinked observations, message bodies, embeddings, provider configuration and old audit rows. Archived states stay out of search and cannot be restored. The original service's HTTP API, PostgreSQL runtime and chat client stay separate. See [import boundaries and evaluation](evaluation/README.md).

## Development

[Report a bug](https://github.com/sunerien/mnemic/issues/new?template=bug_report.yml) or [request a feature](https://github.com/sunerien/mnemic/issues/new?template=feature_request.yml). For a suspected vulnerability, follow the [private reporting instructions](SECURITY.md). Use fictional data in public examples.

The entry point is [cmd/mnemic](cmd/mnemic). The [MCP adapter](internal/tools) and [viewer](internal/console) use the same [storage and decision rules](internal/memory). Read the [contribution guide](CONTRIBUTING.md), [code of conduct](CODE_OF_CONDUCT.md) and [changelog](CHANGELOG.md). Licensed under [Apache 2.0](LICENSE).
