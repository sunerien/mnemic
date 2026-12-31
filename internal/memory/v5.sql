-- Policy settings affect opt-in retrieval only. Do not rewrite observations.
CREATE TABLE retention_policy (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
 constraint_days INTEGER NOT NULL CHECK(constraint_days BETWEEN 1 AND 36500),
 decision_days INTEGER NOT NULL CHECK(decision_days BETWEEN 1 AND constraint_days),
 preference_days INTEGER NOT NULL CHECK(preference_days>0 AND preference_days<decision_days),
 progress_days INTEGER NOT NULL CHECK(progress_days>0 AND progress_days<preference_days)
) STRICT;
INSERT INTO retention_policy VALUES(1,0,365,90,30,7);
PRAGMA user_version=5;
