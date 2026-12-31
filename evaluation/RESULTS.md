# Local Go migration results

The six-method fixture, long-horizon checks and two Oracle retrieval modes ran locally. **Historical replay recovered every dated answer in the synthetic fixture.** The 500-session test tied the vector control. On the public Oracle input, binary features increased the number of questions with a marked turn in the first five from 413 to 430 out of 470. The new Oracle answers have no external judge score or human assessment.

See [the protocol and commands](README.md) for inputs, controls and privacy boundaries. These figures describe the SQLite v4 implementation and the local experimental settings. The standard MCP launch uses keyword retrieval.

## Offline task context comparison

[Protocol and command](README.md#context-selection) · [Frozen inputs](context_test.go). This is a separate selection test with nine synthetic candidate lists and ten designated record IDs. Each cell shows target IDs kept and estimated context tokens. The same frame and estimator apply to both.

| Case | Prefix | Task |
| --- | --- | --- |
| Long first entry, Chinese and English | 0/2 · 0 | 2/2 · 17 |
| Repeated policy, additional decision | 1/2 · 25 | 2/2 · 22 |
| Pinned rule with a replacement | 0/1 · 7 | 1/1 · 7 |
| Explicit prerequisite | 0/1 · 7 | 1/1 · 7 |
| Recent progress | 0/1 · 7 | 1/1 · 7 |
| Today's task against an older constraint | 1/1 · 7 | 0/1 · 7 |
| One-token limit | 0/1 · 0 | 0/1 · 0 |
| Duplicate prose | 1/1 · 25 | 1/1 · 13 |
| Empty pool | No targets · 0 | No targets · 0 |
| **Total** | **3/10 · 78** | **8/10 · 80** |

Task selection spent two more estimated tokens overall. Skipping repeated text saved 15, while filling space after the long entry used 17. The type bonus displaced the intended task in one case. Neither policy could fit the one-token case. The deliberately small stress cases measure packing behavior. They cannot predict real-world recall, model token counts or answer quality.

## Synthetic decisions

Two complete runs of `go run ./evaluation/benchmark` produced byte-identical JSON on this machine. Each method answered the same 100 questions across 20 isolated projects. The deterministic reader recognizes the generated wording. The input column counts bytes of questions and visible records. The last column bounds the six-measure mean when some rates have no denominator.

| Method | Exact answers | Stale facts / visible facts | Input bytes | Mean range |
| --- | ---: | ---: | ---: | ---: |
| No memory | 40 | 0 / 0 | 7,015 | 6.67–56.67% |
| One-message window | 60 | 0 / 60 | 22,421 | 35.00–68.33% |
| Full visible history | 100 | 60 / 180 | 44,367 | 61.11–94.44% |
| Top-three binary vectors | 82 | 58 / 178 | 41,547 | 58.24–91.57% |
| Single replaceable fact | 80 | 0 / 80 | 14,216 | 80.00% |
| Mnemic, current only | 80 | 0 / 79 | 14,130 | 80.00% |

Both fact stores made 60 expected transitions in 60 writes. Current-only Mnemic handled 40/40 conflict questions and 0/20 historical questions. Looking up the matching predecessor gave 100/100 exact answers at 14,075 input bytes. A second predecessor added no gain in this fixture. In the ten single-switch trials, date-aware read-time resolution moved the RRF control from 80 to 100 correct. The other nine changes tied their controls on exact answers, including the 79 reranking calls. Equal answer counts in a templated corpus give limited information about a policy on noisy data.

## Longer histories

Twenty streams each contain 500 sessions. Each checkpoint has 60 questions. Depth zero uses the current decision. Depth one and two permit earlier published versions.

| Sessions | Depth 0 | Depth 1 | Depth 2 | Vector | Depth 2 input bytes | Vector input bytes |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 30 | 50 | 60 | 60 | 13,760 | 20,424 |
| 100 | 30 | 50 | 60 | 60 | 13,760 | 20,424 |
| 500 | 30 | 50 | 60 | 60 | 13,760 | 20,394 |

The original target also requires a strict lead over the vector control. All three comparisons fail that condition. The synthetic distractors were easy for both methods. Only recognized decisions are written to the memory store, so this measures survival across sessions and gives no throughput estimate for 10,000 stored facts.

## Measured local reader

A second experiment used Qwen2.5 0.5B GGUF with a CPU-only, offline llama-server, one parallel slot, four threads, a 4,096-token context, temperature 0 and seed 12. Input counts came from the completion endpoint. This experiment uses a top-one vector control, RRF retrieval and exact-string grading. It has different settings from the rule-based study.

| Method | Correct at 1,900 tokens (100 questions) | Input / output tokens | Correct at 120 tokens (85 questions) | Input / output tokens |
| --- | ---: | ---: | ---: | ---: |
| No memory | 2 | 6,839 / 791 | 1 | 5,755 / 702 |
| One-message window | 20 | 10,090 / 415 | 20 | 8,658 / 368 |
| Full visible history | 27 | 14,997 / 393 | Outside budget | — |
| Top-one binary vector | 53 | 9,573 / 392 | 40 | 8,161 / 348 |
| Single replaceable fact | 33 | 8,677 / 428 | 20 | 7,265 / 384 |
| Mnemic, current only | 33 | 8,655 / 421 | 20 | 7,243 / 376 |

The 120-token cohort contains only questions whose full prompt exceeded that limit. Across both cohorts, 1,025 responses used 100,931 input and output tokens. Another 411 one-token probes used 42,867 tokens including their inputs. The vector control led both answer comparisons. Model size, prompt, exact formatting and the evidence budget all affect the outcome. These local counts imply no hosted pricing or quality guarantee.

## LongMemEval Oracle

Both retrieval reports were reproduced twice on 500 questions and 10,960 turns. The 30 abstention questions are excluded from the evidence metrics. There are 886 annotated turns across the other 470 questions. A hit counts a question with at least one marked turn in the first five. Complete coverage requires every marked turn for that question.

| Selector | Hit questions | Complete coverage | Marked turns retrieved | MRR@5 |
| --- | ---: | ---: | ---: | ---: |
| Last five turns in input order | 78 | 52 | 78 | 0.0805 |
| Keyword and topic | 413 | 287 | 575 | 0.6599 |
| Keyword, topic and binary features | 430 | 325 | 633 | 0.7093 |

The binary route is an untrained token-overlap control. Gold labels, expected answers and human review decisions remain outside generation. Oracle narrows the history to relevant sessions before retrieval. Applying these numbers to a full-history corpus or counting retrieved evidence as correct answers would overstate the result.

The offline Qwen2.5 0.5B reader generated two responses for each of 500 distinct questions in the binary-feature run. Both arms used the same template and 48-token output limit. The evidence report recorded during generation matched the retrieval-only run byte for byte.

| Context selection | Input tokens | Output tokens | Responses at length limit | Empty responses |
| --- | ---: | ---: | ---: | ---: |
| Mnemic with binary features | 290,111 | 9,106 | 32 | 0 |
| Last five turns | 315,937 | 8,485 | 20 | 0 |

The local tool exported 30 questions for independent review. Both votes on each question are blank. A response hitting the length limit can omit necessary information. Token totals and the absence of empty responses give no measure of answer accuracy.

Historical worksheets and an existing judged report were independently reconstructed with the Go tools. No historical judgment was reused for the new system. Predictions, external datasets and human votes stay outside this repository.
