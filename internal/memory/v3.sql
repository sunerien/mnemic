-- Each database belongs to one project. Model changes never reinterpret old bytes.
CREATE TABLE embedding_spaces (
 space TEXT PRIMARY KEY,
 dimension INTEGER NOT NULL CHECK(dimension BETWEEN 1 AND 8192),
 UNIQUE(space, dimension)
) STRICT;

CREATE TABLE memory_vectors (
 space TEXT NOT NULL,
 record_id TEXT NOT NULL,
 evidence_id TEXT NOT NULL,
 dimension INTEGER NOT NULL,
 vector BLOB NOT NULL CHECK(length(vector)=8*dimension),
 PRIMARY KEY(space,record_id),
 FOREIGN KEY(space,dimension) REFERENCES embedding_spaces(space,dimension),
 FOREIGN KEY(record_id,evidence_id) REFERENCES evidence(record_id,id)
) STRICT;
CREATE INDEX vectors_by_record ON memory_vectors(record_id);

CREATE TRIGGER invalidate_vectors AFTER UPDATE OF revision,status ON records
WHEN OLD.revision<>NEW.revision OR OLD.status<>NEW.status
BEGIN
 DELETE FROM memory_vectors WHERE record_id=NEW.id;
END;

PRAGMA user_version=3;
