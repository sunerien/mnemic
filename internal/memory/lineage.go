package memory

import (
	"context"
	"time"
)

type Published struct {
	EvidenceID    string     `json:"evidence_id"`
	Revision      int        `json:"revision"`
	Value         string     `json:"value"`
	JSON          bool       `json:"json,omitempty"`
	Valid         time.Time  `json:"valid_at"`
	Recorded      time.Time  `json:"recorded_at"`
	ValidUntil    *time.Time `json:"valid_until,omitempty"`
	RecordedUntil *time.Time `json:"recorded_until,omitempty"`
}

// Lineage is pinned to the evidence returned by the lookup. Move backwards
// only across published versions, never over a retraction or a detached branch.
func (s *Store) Lineage(ctx context.Context, id, evidence string, depth int) ([]Published, error) {
	if !ValidID(id) || !ValidID(evidence) || depth < 1 || depth > 2 {
		return nil, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, `SELECT m.revision,v.revision,v.evidence_id,e.body,coalesce(j.is_json,0),
 o.valid_at,o.recorded_at,o.intent,l.version_id,l.previous_version_id,t.previous
 FROM current_memory m JOIN versions v ON v.record_id=m.id AND v.revision BETWEEN m.revision-? AND m.revision
 JOIN evidence e ON e.record_id=m.id AND e.id=v.evidence_id
 JOIN observations o ON o.evidence_id=e.id AND o.record_id=m.id
 JOIN decision_trace t ON t.seq=o.seq AND t.evidence_id=e.id AND t.record_id=m.id AND t.anchor=e.id
 LEFT JOIN legacy_sources l ON l.record_id=m.id AND l.evidence_id=e.id
 LEFT JOIN evidence_meta j ON j.id=e.id
 WHERE m.id=? AND m.status='active' ORDER BY v.revision DESC`, depth, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Published
	var previous, legacy *string
	for rows.Next() {
		var v Published
		var current int
		var valid, recorded, intent string
		var original, originBefore, before *string
		if err = rows.Scan(&current, &v.Revision, &v.EvidenceID, &v.Value, &v.JSON, &valid, &recorded, &intent, &original, &originBefore, &before); err != nil {
			return nil, err
		}
		if v.Revision != current-len(out) || !ValidID(v.EvidenceID) {
			return nil, ErrUnsafe
		}
		if v.Valid, err = time.Parse(time.RFC3339Nano, valid); err != nil {
			return nil, ErrUnsafe
		}
		if v.Recorded, err = time.Parse(time.RFC3339Nano, recorded); err != nil {
			return nil, ErrUnsafe
		}
		if len(out) == 0 {
			if evidence != v.EvidenceID {
				return nil, ErrConflict
			}
		} else {
			if intent == "RETRACT" {
				return out, nil
			}
			if previous == nil || *previous != v.EvidenceID || legacy != nil && (original == nil || *legacy != *original) {
				return nil, ErrUnsafe
			}
			successor := out[len(out)-1]
			v.ValidUntil, v.RecordedUntil = validEnd(v.Valid, &successor.Valid), &successor.Recorded
		}
		out = append(out, v)
		previous, legacy = before, originBefore
		if original != nil && originBefore == nil {
			return out, nil
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return nil, ErrNotFound
	}
	if len(out) < depth+1 && out[len(out)-1].Revision > 1 {
		return nil, ErrUnsafe
	}
	return out, nil
}
