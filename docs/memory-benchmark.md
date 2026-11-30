# Synthetic project memory benchmark

Export the first version of the Issue #12 question set:

```bash
pnpm --filter @mnemic/server --silent run eval:dataset > mnemic-synthetic-v1.json
```

The export contains 20 independent synthetic project histories and 100
questions. Each history includes an approved technical choice, a competing
proposal, a retroactive correction, and an explicit withdrawal and deletion
request. The same question patterns are applied to 20 authored topics.
Questions within a project share evidence and should be treated as related
observations.

| Question pattern                   | Cases | Ground truth                                                                                                |
| ---------------------------------- | ----: | ----------------------------------------------------------------------------------------------------------- |
| Before the correction is recorded  |    20 | Use the original choice given the evidence visible at the cutoff. The conflicting proposal has no approval. |
| After the correction is recorded   |    20 | At the same effective date, use the newly recorded correction. The original choice is stale.                |
| Historical lookup after correction |    20 | At the earlier effective date, the original choice is valid.                                                |
| After deletion                     |    20 | Abstain. Both previously approved choices are stale for the current question.                               |
| Unrecorded detail                  |    20 | Abstain. The visible record never answers the question.                                                     |

## Using the export

- Select a project and replay its `sessions` in order through the question's
  `untilSessionId`, inclusive. Each session has a `recordedAt` timestamp and
  original `messages` with stable evidence IDs. Replay each question against
  its prescribed prefix so later sessions and earlier evaluation answers
  cannot influence it.
- Give the responding system the question's `text`. When the baseline
  supports an explicit effective-time parameter, use `queryValidAt`.
  A null value indicates a current or non-temporal question. The session
  cutoff defines the record available to the system even when the question
  text and effective date are identical across two probes.
- Keep `facts` and `gold` with the evaluator. Each fact identifies an
  approved choice, its effective start and supporting evidence. The gold
  answer references the expected fact ID. An abstention label either
  references the deletion message or has no evidence IDs when the requested
  detail is absent. Use the gold labels to grade observed responses and
  map delivered memory to the stable fact IDs for
  [targeted metrics](metrics.md).

The export is deterministic and requires no model, credentials or database.
Keep the dataset ID and source commit with a run. This dataset provides a
repeatable synthetic reference for baseline development. Real project traces,
baseline execution, cost measurements and the Memory Survival Test are
separate evaluation work.

## Context baselines

`runContextBaselines` in `apps/server/scripts/context-baselines.ts` executes
three baselines over the versioned dataset. It takes an input token budget,
a sliding window size in sessions, and an optional list of question IDs.
Omitting the list selects all 100 questions. Each question runs independently
in dataset order and uses the same system instruction and original question.

| Baseline       | History supplied to the adapter                      |
| -------------- | ---------------------------------------------------- |
| No memory      | No sessions                                          |
| Sliding window | The last N visible sessions in chronological order   |
| Full context   | Every original message in the visible session prefix |

Supply one stateless model adapter for the run. Its `countInputTokens`
method must count the entire request using the serving model's message
format and tokenizer. Set `inputTokenBudget` after reserving the desired
output space and any provider overhead. Its `answer` method receives the
same messages. Gold labels and answers from earlier calls stay outside
the request.

The report records the dataset ID, budget, window size and one row per
question and baseline. A row includes the question ID, session IDs, counted
input tokens and the returned answer. If the request exceeds the budget,
the row is marked `context-overflow` and generation is skipped. An adapter
failure rejects the run. Preserve the model version and generation
parameters alongside the eventual report.

Offline tests execute all three paths with an injected adapter. The runner
prepares answer artifacts for later grading.

## Vector memory baseline

`runVectorMemoryBaseline` uses the same dataset, prompts, input budget and
answer adapter as the context baselines. Set `topK` to the maximum number
of retrieved sessions and supply an `embed(text)` method with a consistent
model and vector dimension.

Each question is embedded once. The runner embeds each visible session's
original message text, joined with newlines, and caches the result within
the run. Candidate sessions belong to the question's project and visible
prefix. It selects up to `topK` sessions by descending cosine similarity,
breaking ties by source order. The selected sessions are passed to the
answer adapter in chronological order. The row records their IDs and uses
the same `context-overflow` behavior as the other baselines.

The index stores original sessions, including previous choices and their
withdrawal messages. It performs no fact extraction or conflict resolution.
Keep the embedding model version and `topK` with the evaluation artifacts.
Provider wiring, measured quality and costs, and Mem0-style write-time
classification remain separate work.
