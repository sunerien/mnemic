# Salience confirmation time

To measure time since confirmation, use the belief's `last_confirmed_at` when
present and `created_at` otherwise. Keep this clock separate from version
timestamps. Replacing a value creates a version, and even a rejected challenge
can increase `evidence_count`. Neither event confirms the current value.

## Write behavior

- A new belief starts with a null confirmation time. A subsequent `strengthen`
  can advance it in the same SQL update as the evidence count and confidence.
- PostgreSQL takes the later of the existing confirmation and the incoming
  Observation's `recorded_at`. This preserves microseconds and handles
  out-of-order resolution. A claim's `valid_time`, the message time and worker
  completion time do not determine the interval.
- The timestamp update requires an active belief that still points to the
  evaluated version. The version must belong to that belief and remain open
  in recorded time. The incoming and source Observations must match the
  belief's project, subject and attribute. Their Evidence messages must be
  distinct and both conversations must belong to that project. Observations
  recorded before belief creation cannot advance the clock.
- Normal ingestion skips redelivery of the same Evidence for the same
  normalized group. The timestamp checks only govern this new field. They
  leave the existing Resolver decisions, confidence and counting rules intact.
  Direct Resolver callers still need to deduplicate and validate inputs.
- Ignore, retract, weaken, extend, supersede and retrieval leave the timestamp
  alone. A version change preserves the belief's previous confirmation time.

The stored salience baseline stays unchanged on confirmation. This change
provides a clock for subsequent projections. It does not enable decay,
alter ranking or change the separate experimental read reinforcement policy.

## Deployment

Run `pnpm --filter @mnemic/server db:migrate` before deploying the server.
Migration `0020_salience_confirmation.sql` adds one nullable `timestamptz`
without a default or backfill. Schedule the table lock away from long
transactions. Existing rows have no recorded confirmation until a qualifying
write. Historical confirmations cannot be inferred from the count alone.

The belief HTTP views keep their existing fields. Whole-row memory exports
include `last_confirmed_at` inside the belief's `row_json`. Consumers should
handle older exports without that field and newer rows with null.

To roll back, deploy the previous server and retain the column and migration
journal. Older writers leave the timestamp untouched, so confirmations
processed by those writers will be missing after an upgrade.
