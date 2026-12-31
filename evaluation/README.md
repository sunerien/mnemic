# Reproducing the memory checks

Run from the repository root with Go 1.25 or later. Start with the [measured results and limitations](RESULTS.md). The default benchmarks use disposable SQLite projects and loopback fixtures. They do not read `MNEMIC_HOME` or require a paid model.

```sh
go test -count=1 -v ./evaluation/...
go test -count=1 -race ./...
```

## What the checks measure

- `TestLegacyOracle` checks the Go implementation against [frozen outputs](testdata/legacy.json) produced by the earlier TypeScript `memory-core`. Seven sources map to authority and reliability. Forty gate rows cover score thresholds, specificity, short entities and UTF-16 length. The 448 policy rows cross seven sources, four intents, four input values, two time directions and both authority settings against the current project-file value "SQL". The fixture records inputs followed by expected outputs. `TestLegacyStructuredValues` adds [1,024 pairs](testdata/structured.json) generated with the original comparator, including nested objects, arrays and Unicode values. All frozen tests run without a TypeScript runtime. The Go parser also rejects ambiguous keys and preserves distinct large numbers.
- `TestDurableDecisions` writes 50 groups of four conflicting facts and 100 distractors into a temporary SQLite file. It closes and reopens the store, then issues 200 exact-key searches across four conditions. With authority enabled, a user update wins over a newer document. The authority ablation deliberately reverses that result. Two earlier validity cutoffs isolate late arrivals. These scenarios test deterministic behavior, not natural-language answer accuracy.
- `evaluation/compare` recomputes paired counts from existing, already judged LongMemEval files. It joins on `question_id`, rejects duplicates, incomplete pairs and mixed judges, and prints aggregate counts only. Each JSONL row needs `question_id` and `autoeval_label` with a model string and a boolean label. It may include `hypothesis`. This two-file mode does not verify answer text against a prediction batch. The first input is the system under study.

```sh
go run ./evaluation/compare /path/to/mnemic.jsonl /path/to/baseline.jsonl
```

Historical predictions and private reviews stay outside the source package. Recounting historical labels cannot establish the accuracy of a new implementation. A new comparison requires fresh predictions, the same judge protocol and independent review.

## Six methods, ablations and long-horizon study

```sh
go run ./evaluation/benchmark --smoke
go run ./evaluation/benchmark
```

The short run exercises the first two projects. The complete run uses 20 [scenarios](benchmark/scenarios.json). The [generator](benchmark/data.go) supplies plain text at each step. A narrow [rule reader](benchmark/rules.go) recognizes the study's phrasing. It receives the question and visible records. Expected answers, stale choices and write labels go to the scorer separately.

- The five controls use no memory, the most recent message, the visible prefix, the top three binary vector matches in input order, and one replaceable fact per project (`mem0-style`). The last is a local approximation. No external memory product runs.
- Mnemic uses its actual SQLite write and retrieval paths. The primary comparison weights keyword and binary vectors equally. The RRF control also matches topics and entity labels. The [binary fixture](internal/binarymodel/binary.go) hashes tokens into 1,024 coordinates and supplies a query-coverage reranker. It has no learned semantics. Ties in experimental stores use insertion order. Operator projects retain random record IDs.
- [Ten one-switch variants](benchmark/replay.go) change keyword, vector, entity matching, time eligibility, admission, authority, reinforcement, decay, reranking or resolution at read time. Compare each variant with its named control. Admission and authority may be disabled only in disposable experimental stores.
- One study checks a proposal, a correction, a dated question, a withdrawal and an unknown fact. The second walks 500 sessions in each project and checks the choice in session 7, change since session 20 and current choice at 50, 100 and 500 sessions. Only approved decisions cross the write boundary. The history variants start from the same retrieved anchor with up to one or two published predecessors.
- The six measures are write precision, noise rate, conflict accuracy, temporal accuracy, stale recall rate and correct abstention decisions. A correct abstention decision includes answering an answerable question even if its content is wrong. The mean inverts noise and stale rates. Missing denominators remain null. Its lower and upper bounds cover all possible missing scores. Exact answer counts are separate. Byte counts sum question bytes and UTF-8 bytes of newline-joined records, excluding formatting and instructions.

For measured token budgets and model answers, configure a **trusted local** Qwen-compatible text completion service. The two budgets are a separate experiment. Test with `--smoke` before the full run.

```sh
export MNEMIC_EVAL_READER='{"base":"http://127.0.0.1:8000","model":"qwen2.5:0.5b"}'
go run ./evaluation/benchmark --scale --smoke
go run ./evaluation/benchmark --scale
```

The reader calls `/v1/completions` with temperature zero and seed 12. Each distinct prompt gets a one-token count probe, metered separately. The first comparison uses six methods with a 1,900-token ceiling. The second uses the largest measured input among the five bounded methods as its ceiling, then selects questions whose full context exceeds it. It reruns those five methods on the shared subset. Both arms use top-one vector retrieval for the vector baseline, RRF for Mnemic, and at most 32 generated tokens. The exact string `insufficient evidence` counts as abstention. Per-project write counts include the entire ingest sequence. All answer receipts must match the probes.

## LongMemEval Oracle

Use the original unmodified `longmemeval_oracle.json` as `REFERENCE`. The [loader](oracle/main.go) accepts the 500-row file with SHA-256 `821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c`. The dataset and predictions are excluded from distribution. No command fetches them. Use a fresh private output directory.

```sh
umask 077
REFERENCE=/absolute/path/to/longmemeval_oracle.json
OUT="$(mktemp -d)"
go run ./evaluation/oracle --ids < "$REFERENCE" > "$OUT/ids.txt"
go run ./evaluation/oracle < "$REFERENCE" > "$OUT/lexical.json"
go run ./evaluation/oracle --binary < "$REFERENCE" > "$OUT/binary.json"
```

Each question gets an isolated project. Each turn becomes one typed observation containing its date, role and text. Evidence selection uses the question alone. Reference answers and marked turns are held apart until scoring. The comparison takes the last five turns in input order. The Oracle subset already narrows the available sessions. Evidence retrieval rates cannot establish generated answer quality. The `--local` option replaces `--binary` with a local embedding service from `MNEMIC_LOCAL_MODELS`. It requires an embedding model and rejects a configured reranker.

With the local reader above, generate two predictions per question. Both prompts use the same template, up to five turns, each clipped at a UTF-8 boundary within 520 bytes plus an ellipsis, and a 48-token output limit. `--offset` and `--limit` allow consecutive slices. Concatenate complete slices in source order before export. A failed generation can leave a partial file.

```sh
go run ./evaluation/oracle --binary --predict < "$REFERENCE" > "$OUT/pairs.jsonl" 2> "$OUT/retrieval.json"
go run ./evaluation/oracle --pairs "$OUT/pairs.jsonl" --export stats < "$REFERENCE"
go run ./evaluation/oracle --pairs "$OUT/pairs.jsonl" --export html < "$REFERENCE" > "$OUT/review.html"
go run ./evaluation/oracle --pairs "$OUT/pairs.jsonl" --export blind < "$REFERENCE" > "$OUT/blind.json"
```

Open `review.html` locally. The Chinese interface retains the original question and answer language. Score A and B independently against the reference. Save progress before refreshing. The sample uses seed 13 and 30 questions. The worksheet binds to the full pair set. Keep model identities and judge labels hidden during review. The following command checks a completed export and reports the reviewer's pair counts.

```sh
go run ./evaluation/oracle --pairs "$OUT/pairs.jsonl" --export votes --review "$OUT/completed.json" < "$REFERENCE"
```

For external judging, `--export mnemic` and `--export baseline` emit separate `question_id` and `hypothesis` JSONL files. Keep them private. If independently judged files are already available, bind them to the same prediction batch before interpreting the labels. Each judged row must contain those exact two fields and an `autoeval_label` object with a `model` string and a boolean `label`. The following command rejects missing, duplicate or mismatched answers, even with matching question IDs. Omit `--review` to calculate only the judge results.

```sh
go run ./evaluation/oracle --pairs "$OUT/pairs.jsonl" --export audit \
  --judged-mnemic "$OUT/mnemic-judged.jsonl" --judged-baseline "$OUT/baseline-judged.jsonl" \
  --review "$OUT/completed.json" < "$REFERENCE"
```

For historical runs, `go run ./evaluation/compare --blind < run.json` builds a sheet from a [version-one run](internal/review/sheet.go). `go run ./evaluation/compare --audit completed.json < run.json` recomputes paired scores, per-task accuracy, abstention and agreement with existing judgments. This audit requires the recorded `gpt-4o-2024-08-06` judge on both arms. The agreement check requires at least 85% independently on both. A fresh human-only vote count has no judge agreement. These tools never submit requests to a judge.

## Retrieval comparison

```sh
go run ./evaluation/retrieval
MNEMIC_LOCAL_MODELS='{"base":"http://127.0.0.1:8000","embed":"local-embedding","min_cosine":0.3}' \
  go run ./evaluation/retrieval --local
```

Both commands create a private temporary SQLite database, write [12 synthetic records](retrieval/fixture.go), build the index, reopen it and run 22 single-target searches and four unanswerable searches per method. Neither opens the configured project directory. The default command uses a loopback fixture with a hand-written vocabulary and an overlap scorer. It checks the pipeline and counts embedding inputs across all searches. The optional second command requires a trusted embedding endpoint and omits reranking. Remove any `rerank` setting for this comparison.

- **Hit@1** counts correct first results. **Recall@5** counts queries where the target appears anywhere in the first five. **MRR@5** averages reciprocal rank, assigning zero to misses. Each denominator is the 22 positive queries.
- **Negative abstention rate** measures how often a search with no relevant memory returns an empty list. Its denominator is four. Higher is better.
- Compare the default keyword route, vector-only weights, reciprocal rank fusion (RRF), weighted fusion (0.3 keyword, 0.1 topic, 0.6 vector) and, in fixture mode, RRF followed by scoring. Each method uses the same queries. Results measure retrieval only. The synthetic vocabulary deliberately includes synonyms from the test and cannot establish model quality.

### Local example

One offline run used existing Qwen2.5 0.5B GGUF weights via `llama-server --offline --embeddings --pooling mean` on CPU, with 896 coordinates. The model is a general chat model. Each run started with 12 missing records and reopened with zero missing. The table shows counts for weighted fusion at four cosine cutoffs and the keyword reference.

| Method | Top 1 | Top 5 | MRR@5 | Correct abstentions |
| --- | ---: | ---: | ---: | ---: |
| Keyword | 12/22 | 12/22 | 0.545 | 3/4 |
| Weighted, 0.30 | 14/22 | 15/22 | 0.652 | 1/4 |
| Weighted, 0.50 | 14/22 | 15/22 | 0.652 | 1/4 |
| Weighted, 0.70 | 12/22 | 13/22 | 0.568 | 3/4 |
| Weighted, 0.85 | 12/22 | 12/22 | 0.545 | 3/4 |

The small set illustrates a trade-off. A higher cutoff removed false matches along with useful matches. Model builds, batching and tie ordering can change scores. Use representative queries and a separate validation set before choosing a cutoff for a deployment. These figures are independent of the historical LongMemEval results.

## Decision semantics

Local operators use `observe` to choose the evidence channel. Only use trusted metadata. The authority order is `USER_CORRECTION` (70), `USER_EXPLICIT` (60), `PROJECT_FILE` (50), `TOOL_OBSERVATION` (40), `DOCUMENT` (30), `WEB_CONTENT` (20), `AGENT_INFERENCE` (10). Model output has no control over this field. Accepted manual proposals use correction authority.

Typed observations require a key. Kinds are `fact`, `preference`, `decision`, `progress` and `experience`. Experience requires the `TOOL_OBSERVATION` channel. The gate drops confidence below 0.3 or vague candidates below 0.4 importance. Remaining confidence below 0.6 or specificity below 0.5 requires review. A weaker source or agent inference extending a confirmed string also requires review to guard against negation. Gate score and final disposition can differ. Explicit `retain` keeps its original approval path.

Replay orders events by their SQLite sequence. Valid time and recording time are independent cutoffs. A retraction removes the selected value. Soft deletion also excludes the group from replay. Proposals enter replay only after approval. Decisions and versions reference evidence. Native history recomputes visible events and maintains a separate decision timeline. A backdated replacement can reduce a predecessor's validity interval to zero while preserving both recording timestamps. A strengthening event adds 0.1 to confidence and refreshes confirmation time. An authority challenge subtracts 0.2. Late evidence preserves the current score. Scores stay between zero and one. Replay limits apply before filtering.

Hybrid retrieval ranks up to 128 lexical hits and optionally scans the active vector index. The entity route matches current labels and topic containment. Time eligibility applies to anchors before ranking. Replay cutoffs apply to their evidence. Default RRF uses k=60. Weighted mode accepts nonnegative weights summing to one for keyword, entity and optionally vector. Vector scores below the configured threshold (default 0.3) contribute no signal. Version-specific salience starts at importance. Optional exponential projection uses half-lives of 90, 30 and 7 days for decisions, preferences and progress. Tool experiences use the decision half-life. Facts keep a constant projection. The projection weight is 0.5. Explicit reinforcement adds 0.05 up to one without changing evidence counts. Only the top 20 fused candidates enter replay or reranking. The final budget packs a prefix of up to five results in ranking order.

## Legacy import boundaries

`import-legacy` accepts LF-terminated UTF-8 JSONL from the earlier `mnemic-memory-jsonl` version 1 exporter. The complete input, including other projects, must fit in 16 MiB, with up to 10,000 data rows and 1 MiB per line. Supply the original archive unedited. The loader verifies ordered table counts, unique IDs and the digest before projecting the selected project. A valid digest cannot establish a trusted origin. Preview and apply validate the file independently. Use the same protected file for both.

- Choose a fresh local project. An audit entry from backing up that empty project is safe. Existing data, a prior import, or a non-backup audit event prevent merging. Target identity stays local. The response shows the original export ID, source project ID, destination project ID and counts.
- The importer follows the selected record through version, observation, message and conversation IDs. It checks source authority, subject, attribute, value and project boundaries. Normalized topic collisions, inconsistent intervals, malformed chains, unsafe values and profile overflow fail the whole operation. The preview does not insert imported rows. The confirmed write, indexes and audit event share one transaction.
- Only version-backed observations can supply evidence. The original count, immutable version IDs, conversation and message IDs are available on the timeline. The local supporting evidence count may differ. Late branches remain historical. Detached observations are counted separately. The archive lacks the decision log needed to recompute original conflicts. Imported intervals select the recorded outcome even during authority ablation. Later local events follow the native policy.
- Soft-deleted records can be restored. Previously retracted, superseded or expired states stay archived. Profile selection carries over. Run `consolidate` to preview publication. The importer does not restore an entire service or replicate old chat bodies, vector caches, pending jobs, credentials, audit logs or model configuration.
- A Go SQLite backup is a different format. Reopen its directory with the same project name and `MNEMIC_HOME`. Keep the original copy offline. Do not pass a database or an SQL dump to `import-legacy`.

## Local model contracts

Set `MNEMIC_LOCAL_MODELS` in the launching process. The base must be a literal `http://127.0.0.1:PORT`. Only explicit options enable requests. Each configured capability uses its own model name. Endpoints receive JSON POST with `model`. There is no automatic model download, authentication, redirect, proxy lookup or retry. Each request times out after 30 seconds.

| Setting | Endpoint | Additional request fields | Expected response |
| --- | --- | --- | --- |
| `extract` | `/v1/chat/completions` | `messages`, `temperature` | One message with a JSON object containing key, value, kind, confidence, importance, or the literal JSON text `null` |
| `embed` | `/v1/embeddings` | `input` array of missing active records, with the query prepended on the first search batch only | Indexed `data` array with one nonzero vector per item |
| `rerank` | `/score` | `text_1` query and `text_2` documents | Indexed `data` array with one numeric score per document |
| `tokenizer` | `/tokenize` | `prompt` with the full numbered prefix | Nonempty integer `tokens` array |

SQLite stores unit vectors as little-endian float64 coordinates, 1 to 8,192 per record. A space is identified by a digest of the input format, base URL, embedding model and optional `embed_revision`. The first batch pins its dimension. Change the revision when weights or preprocessing change, including replacements with the same dimension. Previous spaces remain available until the underlying records change. The optional `min_cosine` accepts values in (0, 1] and has no effect on this identity.

Indexing consumes pages of up to 32 records and 64 KiB of document text. The query has its own 1,000-character bound. Inference runs outside the transaction. The writer checks the active evidence again and commits one batch at a time. A model failure retains earlier batches. Concurrent builds can repeat inference but publish one vector per record per space. A conflicting edit may require rerunning the command. The exact scan takes O(active records × dimension) time and retains up to 200 vector candidates before fusion. No approximate nearest-neighbor library or background worker is required.

The token limit covers only the rendered context field, excluding MCP JSON metadata and the rest of a host prompt. Model contract tests use a local mock server. No claim is made about a specific inference server or model's quality.

## Context selection

Run `go test -count=1 -run '^TestContextPolicies$' -v ./evaluation`. The [frozen comparison](context_test.go) starts from ranked synthetic candidates. A separate scorer counts target IDs after both selectors run. The test also reverses input order and checks the rendered size and aggregate regression values. [Results and misses](RESULTS.md#offline-task-context-comparison) are local estimates.

Both estimated policies require `--hybrid --token-budget N` with N from 0 to 1,000,000. They exclude `--models` and reinforcement. Candidates come from the top 20 after optional decay and replay. The report counts earlier exclusions separately. Both render at most five numbered, JSON-quoted entries separated by a newline, up to 65,536 bytes. The estimate is the ceiling of total rendered UTF-8 bytes divided by three. A zero-length block costs zero. The baseline `prefix` stops at the first miss, matching the original stopping rule while using the same estimate and quoting as `task`. The older local tokenizer path keeps its own framing and empty marker.

For `task`, subtract two points per higher-scored record. Add 8 for constraints, 6 for decisions or experience, 3 for preferences, 2 for facts and 0 for progress. Add 4 for evidence recorded less than seven days ago or 2 for less than 30 days. Pins and prerequisites each add 5. Replacements add 8, superseded records lose 8. Each relationship signal applies at most once and only within the pool when both original evidence IDs still match. Historical replay ignores present-day pins and links. Break ties by descending retrieval score then ascending record ID.

After selection of a matching value, exact plain text of 16 or more code points counts as duplicate across topics. Shorter or structured values must also match the key. Different values stay distinct. Inspect `selection.omissions` for candidate and evidence IDs with reasons `duplicate`, `budget`, `byte_limit`, `item_limit` and `prefix_stopped`. No omitted text is returned. An explicit trace saves the explanation alongside selected citations without saving the rendered block.
