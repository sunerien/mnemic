-- Immutable event metadata. Evidence is the only copy of an admitted value.
CREATE TABLE observations (
 seq INTEGER PRIMARY KEY,
 record_id TEXT NOT NULL,
 evidence_id TEXT NOT NULL UNIQUE,
 source TEXT NOT NULL,
 intent TEXT NOT NULL,
 valid_at TEXT NOT NULL,
 recorded_at TEXT NOT NULL,
 kind TEXT NOT NULL,
 importance REAL NOT NULL CHECK(importance BETWEEN 0 AND 1),
 action TEXT NOT NULL,
 reason TEXT NOT NULL,
 reviewed INTEGER NOT NULL CHECK(reviewed IN (0,1)),
 FOREIGN KEY(record_id,evidence_id) REFERENCES evidence(record_id,id)
) STRICT;
CREATE INDEX observation_order ON observations(record_id,seq);

-- V1 can only establish provenance for published versions. Leave repeats alone.
INSERT INTO observations(record_id,evidence_id,source,intent,valid_at,recorded_at,kind,importance,action,reason,reviewed)
 SELECT v.record_id,v.evidence_id,
 CASE WHEN revision=1 THEN 'USER_EXPLICIT' ELSE 'USER_CORRECTION' END,
 CASE WHEN revision=1 THEN 'ASSERT' ELSE 'CORRECT' END,
 v.recorded,v.recorded,'fact',1,
 CASE WHEN revision=1 THEN 'create' ELSE 'supersede' END,'legacy',revision>1
 FROM versions v ORDER BY v.record_id,v.revision;

-- A first proposal has no record or version to bind the original pending FK to.
CREATE TABLE proposals (
 id TEXT PRIMARY KEY, topic TEXT NOT NULL, body TEXT NOT NULL, received TEXT NOT NULL
) STRICT;
CREATE TABLE gate_results (
 id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, valid_at TEXT NOT NULL,
 scores TEXT NOT NULL CHECK(json_valid(scores))
) STRICT;

DROP VIEW current_memory;
CREATE VIEW current_memory AS
 SELECT r.id,r.topic,r.revision,
 CASE WHEN o.intent='RETRACT' THEN 'retracted' ELSE r.status END AS status,
 r.created_at,v.evidence_id,e.body
 FROM records r JOIN versions v ON v.record_id=r.id AND v.revision=r.revision
 JOIN evidence e ON e.record_id=r.id AND e.id=v.evidence_id
 JOIN observations o ON o.record_id=r.id AND o.evidence_id=e.id;
PRAGMA user_version=2;

CREATE TABLE reinforcement (
 evidence_id TEXT PRIMARY KEY REFERENCES observations(evidence_id),
 boost REAL NOT NULL CHECK(boost BETWEEN 0 AND 1)
) STRICT;
