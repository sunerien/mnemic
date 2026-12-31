-- A link belongs to one project and cites the versions the operator saw.
-- Newer dependents point toward prerequisites in the cycle check.
CREATE TABLE decision_links (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES project(id),
 kind TEXT NOT NULL CHECK(kind IN ('depends_on','causes','supersedes')),
 source_id TEXT NOT NULL,
 target_id TEXT NOT NULL CHECK(target_id<>source_id),
 source_evidence_id TEXT NOT NULL,
 target_evidence_id TEXT NOT NULL,
 origin TEXT NOT NULL CHECK(origin='USER_EXPLICIT'),
 created_at TEXT NOT NULL,
 ended_at TEXT CHECK(ended_at IS NULL OR ended_at > created_at),
 dependent TEXT GENERATED ALWAYS AS (CASE WHEN kind='causes' THEN target_id ELSE source_id END) VIRTUAL,
 prerequisite TEXT GENERATED ALWAYS AS (CASE WHEN kind='causes' THEN source_id ELSE target_id END) VIRTUAL,
 FOREIGN KEY(source_id,source_evidence_id) REFERENCES evidence(record_id,id) ON DELETE CASCADE,
 FOREIGN KEY(target_id,target_evidence_id) REFERENCES evidence(record_id,id) ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX open_decision_link ON decision_links(source_id,target_id,kind) WHERE ended_at IS NULL;
CREATE INDEX link_order ON decision_links(dependent,prerequisite) WHERE ended_at IS NULL;
CREATE INDEX links_from ON decision_links(source_id,created_at);
CREATE INDEX links_to ON decision_links(target_id,created_at);
CREATE INDEX link_visibility ON audit(target) WHERE action IN ('delete_memory','restore');
PRAGMA user_version=6;
