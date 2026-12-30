-- Materialize the outcome, keeping all source text in immutable evidence.
CREATE TABLE decision_trace (
 seq INTEGER PRIMARY KEY REFERENCES observations(seq),
 record_id TEXT NOT NULL REFERENCES records(id),
 evidence_id TEXT NOT NULL UNIQUE,
 previous TEXT,
 anchor TEXT NOT NULL,
 confidence_before REAL CHECK(confidence_before BETWEEN 0 AND 1),
 confidence_after REAL CHECK(confidence_after BETWEEN 0 AND 1),
 confirmed_at TEXT,
 policy TEXT NOT NULL,
 FOREIGN KEY(record_id,evidence_id) REFERENCES evidence(record_id,id),
 FOREIGN KEY(record_id,previous) REFERENCES evidence(record_id,id),
 FOREIGN KEY(record_id,anchor) REFERENCES evidence(record_id,id)
) STRICT;
CREATE INDEX trace_order ON decision_trace(record_id,seq);
PRAGMA user_version=4;

-- Metadata belongs to a published, ignored or proposed piece of evidence.
CREATE TABLE evidence_meta (
 id TEXT PRIMARY KEY,
 subject TEXT NOT NULL,
 attribute TEXT NOT NULL,
 is_json INTEGER NOT NULL CHECK(is_json IN (0,1))
) STRICT;
CREATE TABLE evidence_entities (
 evidence_id TEXT NOT NULL REFERENCES evidence_meta(id) ON DELETE CASCADE,
 label TEXT NOT NULL,
 PRIMARY KEY(evidence_id,label)
) STRICT;
CREATE INDEX entity_lookup ON evidence_entities(label,evidence_id);
CREATE TABLE event_receipts (
 event_id TEXT PRIMARY KEY,
 fingerprint BLOB NOT NULL CHECK(length(fingerprint)=32),
 receipt TEXT NOT NULL CHECK(json_valid(receipt))
) STRICT;

CREATE TABLE proposal_intent (
 id TEXT PRIMARY KEY REFERENCES gate_results(id) ON DELETE CASCADE,
 intent TEXT NOT NULL CHECK(intent IN ('ASSERT','UPDATE','CORRECT'))
) STRICT;

CREATE TABLE profile_members (
 record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE
) STRICT;
CREATE TABLE profile_revisions (
 revision INTEGER PRIMARY KEY CHECK(revision>0),
 compiled_at TEXT NOT NULL
) STRICT;
-- Hard erasure leaves these IDs unresolved. A reader must verify ownership,
-- publication and visibility at read time, even when reading history.
CREATE TABLE profile_items (
 revision INTEGER NOT NULL REFERENCES profile_revisions(revision),
 position INTEGER NOT NULL CHECK(position>=0),
 section TEXT NOT NULL CHECK(section IN ('stack','progress','issues','other')),
 record_id TEXT NOT NULL,
 evidence_id TEXT NOT NULL,
 PRIMARY KEY(revision,position),
 UNIQUE(revision,record_id)
) STRICT;
CREATE INDEX profile_references ON profile_items(record_id,evidence_id);


CREATE TABLE recall_trace (
 seq INTEGER PRIMARY KEY,
 id TEXT NOT NULL UNIQUE,
 at TEXT NOT NULL,
 snapshot TEXT NOT NULL CHECK(json_valid(snapshot))
) STRICT;


-- Keep only verified identifiers, time bounds and historical source metadata.
CREATE TABLE legacy_import (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 export_id TEXT NOT NULL,project_id TEXT NOT NULL,
 excluded INTEGER NOT NULL CHECK(excluded>=0),
 at TEXT NOT NULL
) STRICT;
CREATE TABLE legacy_records (
 record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
 status TEXT NOT NULL CHECK(status IN ('active','deleted','retracted','superseded','expired')),
 evidence_count INTEGER NOT NULL CHECK(evidence_count>0),
 last_confirmed_at TEXT,
 confidence REAL CHECK(confidence BETWEEN 0 AND 1),
 importance REAL CHECK(importance BETWEEN 0 AND 1),
 salience REAL CHECK(salience BETWEEN 0 AND 1)
) STRICT;
CREATE TABLE legacy_sources (
 record_id TEXT NOT NULL,
 evidence_id TEXT PRIMARY KEY,
 version_id TEXT NOT NULL UNIQUE,
 previous_version_id TEXT,
 conversation_id TEXT NOT NULL,
 message_id TEXT NOT NULL,
 valid_to TEXT,
 recorded_to TEXT,
 confidence REAL CHECK(confidence BETWEEN 0 AND 1),
 FOREIGN KEY(record_id,evidence_id) REFERENCES evidence(record_id,id) ON DELETE CASCADE
) STRICT;

CREATE TABLE retired_event_ids (
 event_id TEXT PRIMARY KEY
) STRICT;
