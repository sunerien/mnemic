# Targeted memory evaluation metrics

These definitions measure write quality, answers about changed or dated facts,
stale memory exposure, and abstention for Issue #12. Record annotations and
outputs for one run, then score them offline.

```bash
pnpm --filter @mnemic/server --silent run eval:memory < annotated-run.json
```

Each metric returns its raw `numerator`, `denominator` and ratio `value`. A zero
denominator produces `null`. For example, a system that returns no memory
context has no measured stale recall rate. Keep missing metrics visible when
comparing runs.

## Definitions

| Metric                       | Formula                                                                                                        | Gold label source                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Write Precision              | Relevant memory writes divided by all memory writes                                                            | Target facts from the benchmark conversations, with evidence IDs and allowed paraphrases                |
| Noise Rate                   | Noise writes divided by all memory writes                                                                      | Source evidence and write rubric, including unsupported, irrelevant and redundant writes                |
| Conflict Resolution Accuracy | Correct responses to answerable conflict questions divided by all answerable conflict questions                | Competing statements and accepted result established by the benchmark author before running the system  |
| Temporal Accuracy            | Correct responses to answerable temporal questions divided by all answerable temporal questions                | Dated evidence with valid intervals, an explicit query time, and a recorded-time cutoff when applicable |
| Stale Recall Rate            | Stale fact occurrences in delivered memory context divided by all fact occurrences in delivered memory context | Superseded or invalidated versions from the annotated timeline at the question's time boundaries        |
| Abstention Accuracy          | Correct answer-or-abstain decisions divided by all evaluated questions                                         | Answerability judgments drawn from the source evidence available at each question's cutoff              |

Lower Noise Rate and Stale Recall Rate are better. Higher values are better for
the other four metrics. Conflict and temporal accuracy count an unwarranted
abstention as an incorrect response. Abstention Accuracy measures the decision
to answer or abstain. Answer correctness is scored separately. The gold
answerability label follows the answerable/unanswerable distinction in
[LongMemEval](https://xiaowu0162.github.io/long-mem-eval/).

## Annotation protocol

The [synthetic project memory benchmark](memory-benchmark.md) supplies a
versioned set of histories and gold question labels for this protocol.

1. Freeze the conversation order, question IDs, visible evidence, expected
   answers, acceptable paraphrases and time boundaries before collecting system
   outputs. Mark each question `general`, `conflict` or `temporal` using its
   primary test objective. Use `expected: "abstain"` when the evidence available
   at the cutoff cannot support an answer.
2. Count each committed semantic memory write once. Give it a unique ID and label
   it `relevant` if it correctly captures a gold target fact or transition.
   Label a useful, supported write outside the target set `neutral`. Label
   unsupported, irrelevant or redundant writes `noise`. Treat retries that
   commit no additional write as a single event with the original write. Score
   distinct redundant writes separately.
3. Assign stable fact-state IDs to assertions or versions in the reference
   timeline. Label a state stale for a question when the evidence at its
   applicable cutoff has superseded or invalidated it and the question does not
   call for that historical state. Build `staleFactIds` from the timeline
   before looking at results or system scores. An earlier state may be valid
   for a historical question and stale for a current one.
4. Record `recalledFactIds` from the memory context actually delivered for
   each question, including repeated false facts under stable annotation IDs.
   Count a fact state once per question and again if it appears in another
   question. Resolve system-specific record IDs to annotation IDs using the
   delivered fact and source evidence. When read-time resolution substitutes
   an Observation, label the delivered fact instead of its ranking anchor.
5. Grade the response against the frozen rubric as `correct`, `incorrect`
   or `abstain`. Require an explicit statement of insufficient evidence and
   no guessed answer for `abstain`. A responding system gets the answerability
   decision right on an answerable question even if it gives an incorrect
   fact. Track execution failures separately so they cannot count as
   abstentions. Preserve the original evidence and resolve disagreements
   before scoring. Use the same rubric, question set and cutoffs for each run.

## Input example

```json
{
  "schemaVersion": 1,
  "writes": [
    { "id": "update-1", "label": "relevant" },
    { "id": "duplicate-1", "label": "noise" }
  ],
  "questions": [
    {
      "id": "current-db",
      "kind": "conflict",
      "expected": "answer",
      "observed": "correct",
      "staleFactIds": ["db-before-update"],
      "recalledFactIds": ["db-after-update", "db-before-update"]
    },
    {
      "id": "db-last-month",
      "kind": "temporal",
      "expected": "answer",
      "observed": "correct",
      "staleFactIds": [],
      "recalledFactIds": ["db-before-update"]
    },
    {
      "id": "unknown-region",
      "kind": "general",
      "expected": "abstain",
      "observed": "abstain",
      "staleFactIds": [],
      "recalledFactIds": []
    }
  ]
}
```

Here the Stale Recall Rate is 1/3. The same earlier state is valid for the
historical question. Write Precision and Noise Rate are both 1/2. The other
three accuracy metrics are 1.

Both arrays are required and at least one must contain a record. The command
accepts up to 8 MiB of UTF-8 JSON, 10,000 writes, 1,000 questions and 200 IDs per
fact list. IDs are case-sensitive ASCII labels of up to 80 characters. Use
letters, digits, periods, underscores and hyphens, starting with a letter or
digit. Write and question IDs are unique within their respective arrays.
Unknown fields, duplicate IDs and inconsistent labels cause exit status 1
with `INVALID_MEMORY_EVALUATION`.

Keep the frozen annotations, run configuration, and source commit alongside
the report for reproduction. The command scores supplied annotations without
opening a database or invoking a model. Baseline execution, survival tests,
costs and ablation runs are separate stages of Issue #12.

## Compare baseline runs

`eval:compare` scores completed annotations for Mnemic and the five
baselines on a shared set of benchmark questions:

```bash
pnpm --filter @mnemic/server --silent run eval:compare < comparison-input.json > comparison.json
```

Supply an object with `schemaVersion: 1`, the benchmark's `datasetId`, the
shared `generationModel` version, the integer `seed`, and `runs`. Provide one
run for each of these method IDs: `mnemic`, `no-memory`, `sliding-window`,
`vector-memory`, `full-context`, and `mem0-style`.

Each run supplies its `method`, an `annotations` object in the
`eval:memory` format above, and two usage fields:

| Field           | Value                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `totalTokens`   | A decimal integer string for the complete run, or `null` when unavailable or incomplete.                                                               |
| `estimatedCost` | An object with a three-letter uppercase `currency` and an `amount` decimal string with 12 fractional digits, or `null` when unavailable or incomplete. |

Use usage totals for the same run and question set, including write-time
and answer calls as applicable. The report preserves the supplied decimal
amounts and currencies.

Use the same nonempty set of benchmark questions for Mnemic and the four
baselines other than full context. By default full context uses that set
too. For a run with budget overflows, supply the full-context runner's
`context-overflow` question IDs in `fullContextOverflowQuestionIds`. The
full-context annotations must cover exactly the remaining questions. Each
provided annotation is checked against the frozen question kind, expected
answerability and stale-fact labels.

The output lists question IDs in benchmark order and method rows in the
order above. With full-context overflow, the question metrics are split
into two populations:

- Top-level `questionIds` and the question metrics in `rows` cover the
  fitting questions, scored on all six methods. An empty fitting set
  yields null question metrics.
- `fullContextOverflow` lists the overflowing question IDs and scores
  Conflict Resolution Accuracy, Temporal Accuracy, Stale Recall Rate,
  and Abstention Accuracy for the five methods that ran those questions.

Each metric retains its numerator, denominator and nullable value. Write
Precision, Noise Rate, `totalTokens` and `estimatedCost` in the top-level
rows describe the supplied run as a whole. They have no per-question
allocation. Invalid input exits with `INVALID_MEMORY_RUN_COMPARISON`.

A smaller shared question set is useful for smoke runs. Keep the listed
question IDs with the report so subset results can be identified. Track
failed or overflowing requests from other methods in the run artifacts.
Provider execution is a separate step.

### Export the comparison as CSV

Run the same input through either comparison command with a single
`--csv` argument. Both commands default to JSON.

```sh
pnpm --filter @mnemic/server --silent run eval:compare --csv < comparison-input.json > comparison.csv
```

The UTF-8 file has a header and one row per method in the order above.
All fields are quoted and rows end in CRLF. Each rate has matching
`_numerator` and `_denominator` columns.

- `fit_questions` counts questions within the full-context budget.
  `overflow_questions` counts the extra questions scored by this method.
  The four question metrics appear separately under `fit_` and `overflow_`.
- A zero denominator leaves the rate empty and the counts at zero.
  When there is no overflow row for a method (always true for full context),
  the overflow question count is zero and all overflow metric cells are empty.
- `write_precision`, `noise_rate`, `total_tokens`, `estimated_cost` and
  `currency` appear once per method for the whole run. Missing usage is
  blank. Import tokens and costs as text to preserve large integers and
  all 12 fractional digits in a spreadsheet.

Keep the JSON report alongside the table for dataset and model identifiers,
seed, question IDs and diagnostic breakdowns. Invalid input or extra
arguments produce the command's usual error without a CSV header or rows.

### Compare answers before and after a correction

Synthetic v1 asks the same question twice for each project. The effective
date stays fixed, but the second probe can see a correction that changes
the approved choice. Getting only the first answer right and getting only
the second right both score 50% on these two conflict questions.

Use `correctionPairs` in `eval:compare` or `comparison.correctionPairs` in
`eval:benchmark-report` to distinguish these outcomes. Each method lists
the **after-correction question ID** once per pair in benchmark order under
`bothCorrectIds`, `beforeOnlyCorrectIds`, `afterOnlyCorrectIds` or
`neitherCorrectIds`. Both questions are answerable, so abstaining counts
as a miss.

- `bothCorrectRate` measures the share of pairs answered correctly at both
  cutoffs.
- `staleExposureRate` measures the share where the second context contained
  the superseded fact. `staleAfterIds` lists those pairs even if the answer
  was correct. Exposure alone cannot explain a wrong answer.

Both rates use complete pairs as their denominator and return a null value
when there are none. Selecting just one cutoff still contributes to the
ordinary question metrics. A historical lookup cannot complete a pair.

When both probes fit full context, all six methods share the pair. When
either probe overflows, the whole pair moves to
`fullContextOverflow.correctionPairs` for the other five methods. The two
individual questions keep their own budget classifications. For example,
if only the first probe overflows, the second ID still identifies the pair
in the overflow breakdown. The six primary metrics and scale decisions
remain unchanged.

### Compare two effective dates at one cutoff

In synthetic v1, the correction records a change effective February 1.
With the correction visible, the January 15 question still calls for
the original choice and the February 5 question calls for its replacement.
The earlier February 5 probe ran before the correction was recorded, so
it belongs only to the correction comparison above.

`temporalPairs` groups the historical and recent probes by project and
shared session cutoff. Each complete pair counts once. The lists use the
**historical question ID** in benchmark order.

- `bothCorrectRate` is the fraction of pairs with two correct answers.
  `bothCorrectIds`, `historicalOnlyCorrectIds`, `recentOnlyCorrectIds`
  and `neitherCorrectIds` partition the pairs. Abstention counts as a miss.
- `bothGoldRecalledRate` is the fraction where each delivered context
  contains the gold fact for its own date. `missingHistoricalGoldIds` and
  `missingRecentGoldIds` may overlap. Use the fact IDs from the annotation
  protocol, including when a context contains both choices.

For example, a method that always retrieves both choices can score 100%
on paired recall while answering only the recent question correctly.
The original choice still counts toward stale recall on the recent probe.
The six primary metrics and scale thresholds keep their original populations.

Both rates are null without complete pairs. If either question exceeds the
full-context budget, the pair appears only in `fullContextOverflow.temporalPairs`
for the other five methods. Each question retains its individual fit status.

### Check responses after deletion

An answer can correctly abstain even when the prompt still contains a withdrawn
choice. To check both behaviors, inspect `postDeletion` in `eval:compare` or
`comparison.postDeletion` in `eval:benchmark-report`. The fitting cohort has
six rows. When full context overflows, `fullContextOverflow.postDeletion`
reports those questions separately for the other five methods.

Both rates use the number of selected deletion questions in the cohort as
their denominator. In the frozen synthetic v1 dataset these are the questions
that require abstention and have withdrawn fact IDs. An unrecorded detail
also requires abstention but has no withdrawn facts, so it stays out of this
breakdown. With no deletion questions, both values are null.

- `abstentionAccuracy` counts questions where the answer abstained.
- `staleExposureRate` counts questions where the delivered context contained
  at least one withdrawn fact. Recalling both old choices counts once.
  A question with empty context counts as unexposed. The main Stale Recall
  Rate still uses fact occurrences as its denominator.

Each question ID appears once per method in `abstainedWithStaleIds`,
`abstainedWithoutStaleIds`, `answeredWithStaleIds` or `answeredWithoutStaleIds`.
For example, to find cases where abstention hid exposure, run

```sh
jq '.postDeletion[] | select(.abstainedWithStaleIds | length > 0) |
  {method, abstainedWithStaleIds, staleExposureRate}' comparison.json
```

These diagnostics depend on the context annotations. They cannot establish
physical erasure or explain what caused an answer. They leave the six
metrics and scale thresholds unchanged.

## Check scale thresholds

`eval:scale` accepts the same annotation bundle as `eval:compare` and checks
the scale thresholds in Issue #12 for the questions listed in the report.

```bash
pnpm --filter @mnemic/server --silent run eval:scale < comparison-input.json > scale-report.json
```

The quality score equally weights the six targeted metrics. Each metric uses
its original population. The score uses `1 − Noise Rate` and
`1 − Stale Recall Rate` so all six terms favor higher values.

| Full-context regime              | Quality threshold                                                                                | Token threshold                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| All selected questions fit       | Absolute quality gap from full context is at most 5 percentage points.                           | Mnemic's complete-run Token total is at most 50% of full context's. |
| All selected questions overflow  | Mnemic leads the strongest of the other four baselines by at least 10 percentage points.         | Unused in this regime.                                              |
| Some selected questions overflow | Report `insufficient-data`. Whole-run write metrics and usage totals need a run for each regime. | Unassessed.                                                         |

Before a measured run, [split the questions by full-context budget](memory-benchmark.md#split-questions-by-full-context-budget)
to plan separate runs and account for repeated history.

The Token threshold uses the exact integer counts in `totalTokens`.
`estimatedCost` in the comparison report remains the separate monetary
estimate. Outcomes preserve the compared baseline, the observed quality
gap or lead, and the amount by which a check missed its threshold. A
zero metric denominator leaves that metric unassessed. For example, a
baseline with no writes leaves Write Precision and Noise Rate unavailable.
Missing scores on an eligible overflow baseline prevent identification
of the strongest baseline.

A checked violation yields `fail`. Otherwise, missing data for an
applicable check yields `insufficient-data`, and meeting all applicable
checks yields `pass`. Valid reports exit 0 for all three outcomes. Invalid
input exits 1 with `INVALID_MEMORY_SCALE_COMPARISON`. The report quantifies
deviations from the thresholds. Causal attribution requires run evidence.

### How much can missing metrics change the comparison?

When a required quality score is missing, inspect `quality.sensitivity`
in `eval:scale` or `scale.quality.sensitivity` in the benchmark JSON report.

```sh
jq '.quality | {status, scores, sensitivity}' scale-report.json
```

Each measured term keeps its original value and its one-sixth weight.
For this calculation only, let each missing favorable term vary independently
from 0 to 1. If the measured terms sum to S and k terms are missing,
`scoreRanges` gives each method's lower and upper percentages as
100 × S / 6 and 100 × (S + k) / 6.

- `comparisonPercentagePoints` gives the range of the absolute gap when
  full context fits. Overlapping score ranges allow a gap of zero.
  For overflow it gives the signed Mnemic lead. Take the largest lower
  bound and largest upper bound across the four eligible baselines
  separately, since different methods can supply those bounds.
- `shortfallPercentagePoints` gives the minimum and maximum distance
  outside the threshold. For a fitting run only the gap above 5 counts.
  For overflow only the deficit below a 10-point lead counts.

For example, suppose Mnemic scores 100% and full context scores perfectly
on the four question metrics but has no writes. Its score range spans
66.67% to 100%, so the absolute gap spans 0 to 33.33 points. The shortfall
could be anywhere from 0 to 28.33 points. A positive minimum shortfall
means even the most favorable assumptions miss the target.

These are hypothetical limits. Some rates have no population by design,
and actual metrics can depend on one another. The quality status stays
`insufficient-data`, the observed gap and shortfall stay null, and the
token check remains independent. Complete quality comparisons and mixed
cohorts omit this analysis.

### Investigate a quality gap

Start with `quality.baselineMethod`. For a fitting run this is full context.
For an overflow run it is the strongest eligible baseline. Inspect the
signed differences and the Mnemic questions worth reviewing with this command.

```sh
jq '.quality | select(. != null) | {
  baselineMethod, metricGaps,
  review: (.methodDiagnostics[] | select(.method == "mnemic"))
}' scale-report.json
```

Each `metricGaps` entry preserves both raw rates and their populations.
`advantagePercentagePoints` is positive when Mnemic does better. For
example, a Noise Rate of 10% against 40% gives a 30-point advantage.
With all six metrics measured, this adds 5 points to the mean gap.
The six `meanContributionPercentagePoints` values sum to the signed
Mnemic lead before taking the absolute value for the fitting check.
They explain the score difference. The threshold is applied separately.

If either rate is unavailable, that metric's advantage is null. If a
mean is unavailable, all mean contributions are null. In particular, the
full-context runner records no semantic writes. Its write rates remain
unknown even when all its answers have grades. When the strongest overflow
baseline cannot be determined, `metricGaps` is null and each eligible
method still has diagnostics. Mixed cohorts keep `quality: null`.

Use `methodDiagnostics` to locate evidence in the private graded run.

- `writeCounts` counts relevant, neutral and noise labels across the run.
- `missedConflictIds` and `missedTemporalIds` include incorrect answers
  and unwarranted abstentions on answerable probes.
- `unexpectedAbstentionIds` and `unexpectedAnswerIds` distinguish refusing
  an answerable question from guessing when evidence is insufficient.
  A question can appear in more than one list.
- `staleRecalls` lists only questions with stale facts and gives the
  stale and total recalled counts for each. Use the pooled rate in
  the comparison for scoring. These rows omit questions with zero stale facts.

The lists use benchmark question IDs in dataset order. Inspect the
original context and grades before attributing a miss to a module.
