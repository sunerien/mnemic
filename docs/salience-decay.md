# Salience decay curves

Use `eval:salience` to plot how recall strength changes between confirmations.
The command runs offline with synthetic inputs. It reads no project data, uses
no model and writes only to stdout. It does not enable the `decay` flag or
change ranking.

## Reproduce a curve

Run from the repository root. The example uses half-lives of 90, 30 and 7 days
to illustrate slow, medium and fast decay. Supply the values for each experiment.
No production defaults have been calibrated.

```sh
curve='{"initialSalience":0.8,"halfLifeDays":{"decision":90,"preference":30,"progress":7},"elapsedDays":[0,3.5,7,14,30,60,90,180]}'
printf '%s\n' "$curve" | pnpm --filter @mnemic/server --silent run eval:salience
printf '%s\n' "$curve" | pnpm --filter @mnemic/server --silent run eval:salience --csv
```

Plot `elapsed_days` on the horizontal axis and `salience` on the vertical axis.
Group the lines by `type`. At day 7 the progress line reaches 0.4. Preference
reaches 0.4 at day 30 and decision at day 90. The fact line stays at 0.8.

## Inputs and model

- `initialSalience` is a number in [0, 1] at creation or the last confirmation.
  The exporter requires a known baseline. The underlying projection preserves
  a missing salience as `null` and never substitutes confidence or importance.
- `halfLifeDays` contains three positive safe integers in days, with
  `decision > preference > progress`. Stable facts have no half-life.
- `elapsedDays` contains 1 to 1,001 strictly increasing, nonnegative samples
  up to `Number.MAX_SAFE_INTEGER`. Fractional days are allowed. Use elapsed
  durations in units of 24 hours.

For the three decaying types, `exponential-v1` computes
`initialSalience × 2^(-elapsedDays / halfLifeDays)`. Each point uses the
same baseline, so adding samples cannot change later values. The calculation
uses JavaScript numbers. Very old observations may underflow to zero.

The JSON report gives the model, initial salience and four rows per sample in
fact, decision, preference and progress order. CSV repeats the model and
baseline on every row. A fact's half-life is JSON `null` or an empty CSV cell.
Unknown fields, invalid inputs or unsupported options produce no report.
The command exits with status 1 and writes `INVALID_SALIENCE_CURVES` to stderr.

## Scope

These curves describe a single interval without new evidence. They do not
identify confirmations in stored history or measure retrieval quality.
Expiry remains a separate [validity check](runtime-time-filter.md).
Issue #10 also tracks confirmation handling, ranking and time-series verification
against real retrieval results.
