CREATE TABLE project (
 singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
 name TEXT NOT NULL, id TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE records (
 id TEXT PRIMARY KEY,
 topic TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK (revision > 0),
 status TEXT NOT NULL CHECK (status IN ('active','deleted')),
 created_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX one_topic ON records(topic) WHERE topic <> '';

-- A version references immutable evidence in the same record.
CREATE TABLE evidence (
 id TEXT PRIMARY KEY,
 record_id TEXT NOT NULL REFERENCES records(id),
 body TEXT NOT NULL,
 received TEXT NOT NULL,
 UNIQUE(record_id,id)
) STRICT;
CREATE TABLE versions (
 record_id TEXT NOT NULL,
 revision INTEGER NOT NULL,
 evidence_id TEXT NOT NULL UNIQUE,
 recorded TEXT NOT NULL,
 PRIMARY KEY (record_id,revision),
 FOREIGN KEY (record_id,evidence_id) REFERENCES evidence(record_id,id)
) STRICT;
CREATE TABLE pending (
 id TEXT PRIMARY KEY,
 record_id TEXT NOT NULL,
 base_revision INTEGER NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('pending','accepted','rejected')),
 FOREIGN KEY (record_id,id) REFERENCES evidence(record_id,id),
 FOREIGN KEY (record_id,base_revision) REFERENCES versions(record_id,revision)
) STRICT;
CREATE INDEX pending_record ON pending(record_id,state);
CREATE TABLE audit (
 action TEXT NOT NULL,
 outcome TEXT NOT NULL,
 target TEXT,
 at TEXT NOT NULL
) STRICT;
CREATE VIRTUAL TABLE search USING fts5(record_id UNINDEXED, terms);
CREATE VIEW current_memory AS
 SELECT r.id,r.topic,r.revision,r.status,r.created_at,v.evidence_id,e.body
 FROM records r JOIN versions v ON v.record_id=r.id AND v.revision=r.revision
 JOIN evidence e ON e.record_id=r.id AND e.id=v.evidence_id;
PRAGMA user_version=1;
