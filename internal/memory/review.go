package memory

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/sunerien/mnemic/internal/memory/admission"
)

type CurrentEvidence struct {
	ID         string    `json:"id"`
	Source     string    `json:"source"`
	Valid      time.Time `json:"valid_at"`
	Recorded   time.Time `json:"recorded_at"`
	Confidence *float64  `json:"confidence"`
}

type ReviewCard struct {
	Pending
	Received time.Time        `json:"received_at"`
	Existing *CurrentEvidence `json:"existing,omitempty"`
	First    bool             `json:"first"`
	Stale    bool             `json:"stale"`
	Expired  bool             `json:"expired"`
	Version  string           `json:"version"`
}

// Resolve both sides together. A first proposal may have acquired a competing
// record since admission. Never reveal the body of an inactive competitor.
const reviewSQL = `WITH waiting(id,rid,topic,body,received,base,first) AS (
 SELECT p.id,p.record_id,r.topic,e.body,e.received,p.base_revision,0
 FROM pending p JOIN current_memory r ON p.record_id=r.id AND r.status='active'
 JOIN evidence e ON e.id=p.id AND e.record_id=r.id WHERE p.state='pending'
 UNION ALL
 SELECT p.id,(SELECT id FROM records WHERE topic=p.topic AND p.topic<>''),p.topic,p.body,p.received,0,1
 FROM proposals p
)
SELECT w.id,w.first,w.topic,w.body,w.received,w.base,w.rid IS NOT NULL,
 coalesce(m.id,''),coalesce(m.body,''),coalesce(m.revision,0),
 coalesce(meta.subject,''),coalesce(meta.attribute,w.topic),coalesce(meta.is_json,0),
 (SELECT json_group_array(label ORDER BY label) FROM evidence_entities WHERE evidence_id=w.id),
 coalesce(o.evidence_id,''),coalesce(o.source,''),coalesce(o.valid_at,''),coalesce(o.recorded_at,''),
 (SELECT confidence_after FROM decision_trace t WHERE t.record_id=m.id AND t.anchor=m.evidence_id ORDER BY t.seq DESC LIMIT 1),` + gateProjection + `
FROM waiting w
LEFT JOIN current_memory m ON m.id=w.rid AND m.status='active'
LEFT JOIN observations o ON o.record_id=m.id AND o.evidence_id=m.evidence_id
LEFT JOIN evidence_meta meta ON meta.id=w.id
LEFT JOIN gate_results g ON g.id=w.id
LEFT JOIN proposal_intent i ON i.id=w.id
WHERE (?='' OR w.id=?) ORDER BY w.id LIMIT ? OFFSET ?`

type reviewQuery interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func (s *Store) ReviewCards(ctx context.Context, f Filter) ([]ReviewCard, error) {
	if !f.valid() || f.Q != "" || f.Deleted {
		return nil, ErrInvalid
	}
	return s.reviewCards(ctx, s.db, "", f.Limit, f.Offset)
}

func (s *Store) reviewCards(ctx context.Context, q reviewQuery, id string, limit, offset int) ([]ReviewCard, error) {
	rows, err := q.QueryContext(ctx, reviewSQL, id, id, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ReviewCard{}
	for rows.Next() {
		var c ReviewCard
		var e CurrentEvidence
		var raw *string
		var valid, recorded, received, entities string
		var matched bool
		err = rows.Scan(&c.ID, &c.First, &c.Key, &c.Candidate, &received, &c.Base, &matched, &c.RecordID, &c.Current, &c.Revision,
			&c.Subject, &c.Attribute, &c.JSON, &entities, &e.ID, &e.Source, &valid, &recorded, &e.Confidence, &raw)
		if err != nil {
			return nil, err
		}
		if c.Received, err = time.Parse(time.RFC3339Nano, received); err != nil || json.Unmarshal([]byte(entities), &c.Entities) != nil || !ValidID(c.ID) {
			return nil, ErrUnsafe
		}
		if c.Proposal, err = decodeProposal(raw); err != nil {
			return nil, err
		}
		if c.First && c.Proposal == nil {
			return nil, ErrUnsafe
		}
		if c.RecordID != "" {
			if _, ok := admission.Source(e.Source); !ok || !ValidID(e.ID) {
				return nil, ErrUnsafe
			}
			if e.Valid, err = time.Parse(time.RFC3339Nano, valid); err != nil {
				return nil, ErrUnsafe
			}
			if e.Recorded, err = time.Parse(time.RFC3339Nano, recorded); err != nil {
				return nil, ErrUnsafe
			}
			c.Existing = &e
		}
		c.Stale = c.First && matched || !c.First && c.Base != c.Revision
		c.Expired = c.Proposal != nil && time.Now().After(c.Received.Add(proposalTTL))
		data, err := json.Marshal([]any{s.ID, c})
		if err != nil {
			return nil, err
		}
		hash := sha256.Sum256(data)
		c.Version = hex.EncodeToString(hash[:])
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) checkReview(ctx context.Context, q reviewQuery, id, version string, accept bool) (ReviewCard, error) {
	if !ValidID(id) || version == "" {
		return ReviewCard{}, ErrInvalid
	}
	rows, err := s.reviewCards(ctx, q, id, 2, 0)
	if err != nil {
		return ReviewCard{}, err
	}
	if len(rows) != 1 || rows[0].Version != version || accept && (rows[0].Stale || rows[0].Expired) {
		return ReviewCard{}, ErrConflict
	}
	return rows[0], nil
}

func (s *Store) PreviewReview(ctx context.Context, id, version string, accept bool) (ReviewCard, error) {
	return s.checkReview(ctx, s.db, id, version, accept)
}

// Recheck the displayed evidence and freshness in the CLI decision transaction.
func (s *Store) ReviewGuarded(ctx context.Context, id, version string, accept, confirm bool) error {
	if !confirm {
		return ErrConfirm
	}
	return s.transaction(ctx, func(tx *sql.Tx) error {
		if _, err := s.checkReview(ctx, tx, id, version, accept); err != nil {
			return err
		}
		return s.review(tx, id, accept)
	})
}
