package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/sunerien/mnemic/internal/memory/admission"
	"github.com/sunerien/mnemic/internal/memory/resolution"
)

const policyVersion = "go-1"

// Backfill decisions from immutable actions, never rerun today's policy on
// historical data. The migration transaction rolls back on a broken chain.
func backfillTrace(tx *sql.Tx) error {
	var last int64
	for {
		var next int64
		err := tx.QueryRow("SELECT seq FROM observations WHERE seq>? ORDER BY seq LIMIT 1", last).Scan(&next)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if err = traceDecision(tx, next, "pre-v4"); err != nil {
			return err
		}
		last = next
	}
}

func traceDecision(tx *sql.Tx, seq int64, version string) error {
	var id, eid, at string
	var d resolution.Decision
	var incoming *float64
	err := tx.QueryRow(`SELECT o.record_id,o.evidence_id,o.recorded_at,o.action,o.reason,
 CASE WHEN o.reason='legacy' THEN NULL WHEN o.reviewed THEN 1.0
 WHEN g.id IS NULL THEN 1.0 ELSE json_extract(g.scores,'$.confidence') END
 FROM observations o LEFT JOIN gate_results g ON g.id=o.evidence_id WHERE o.seq=?`, seq).Scan(&id, &eid, &at, &d.Action, &d.Reason, &incoming)
	if err != nil {
		return err
	}
	recorded, err := time.Parse(time.RFC3339Nano, at)
	if err != nil {
		return ErrUnsafe
	}
	var prior resolution.State
	var before, confirmed *string
	err = tx.QueryRow(`SELECT anchor,confidence_after,confirmed_at FROM decision_trace WHERE record_id=? ORDER BY seq DESC LIMIT 1`, id).Scan(&before, &prior.Confidence, &confirmed)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if confirmed != nil {
		if prior.Confirmed, err = time.Parse(time.RFC3339Nano, *confirmed); err != nil {
			return ErrUnsafe
		}
	}
	after := resolution.Advance(prior, d, incoming, recorded)
	if !after.Confirmed.IsZero() {
		ts := after.Confirmed.UTC().Format(time.RFC3339Nano)
		confirmed = &ts
	}
	anchor := before
	if d.Replaces() {
		anchor = &eid
	}
	if anchor == nil {
		return ErrUnsafe
	}
	_, err = tx.Exec(`INSERT INTO decision_trace(seq,record_id,evidence_id,previous,anchor,confidence_before,confidence_after,confirmed_at,policy)
 VALUES(?,?,?,?,?,?,?,?,?)`, seq, id, eid, before, anchor, prior.Confidence, after.Confidence, confirmed, version)
	return err
}

// Evolution includes non-publishing observations. Revision zero denotes a
// branch, rejected challenge or supporting observation without its own version.
// Proposal preserves the original channel even when a reviewer subsequently
// accepts the observation as a user correction. Older intents may be unknown.
type Proposal struct {
	Source string          `json:"source"`
	Kind   string          `json:"kind"`
	Intent string          `json:"intent,omitempty"`
	Valid  time.Time       `json:"valid_at"`
	Score  admission.Score `json:"score"`
}

const gateProjection = ` CASE WHEN g.id IS NOT NULL THEN json_object('source',g.source,'kind',g.kind,
'valid_at',g.valid_at,'intent',coalesce(i.intent,''),'score',json(g.scores)) END `

func decodeProposal(raw *string) (*Proposal, error) {
	if raw == nil {
		return nil, nil
	}
	var p Proposal
	if len(*raw) > 4096 || json.Unmarshal([]byte(*raw), &p) != nil || p.Valid.IsZero() {
		return nil, ErrUnsafe
	}
	if _, ok := admission.Source(p.Source); !ok {
		return nil, ErrUnsafe
	}
	if p.Intent != "" && p.Intent != "ASSERT" && p.Intent != "UPDATE" && p.Intent != "CORRECT" {
		return nil, ErrUnsafe
	}
	if !p.Score.ValidStored(p.Kind) {
		return nil, ErrUnsafe
	}
	return &p, nil
}

type Evolution struct {
	Reviewed  bool      `json:"reviewed"`
	Proposal  *Proposal `json:"proposal,omitempty"`
	Origin    *Origin   `json:"origin,omitempty"`
	Subject   string    `json:"subject,omitempty"`
	Attribute string    `json:"attribute,omitempty"`
	Entities  []string  `json:"entities,omitempty"`
	Observation
	resolution.Decision
	Policy        string     `json:"policy"`
	Kind          string     `json:"kind"`
	Previous      string     `json:"previous_evidence_id,omitempty"`
	Revision      int        `json:"revision,omitempty"`
	Before        *float64   `json:"confidence_before"`
	After         *float64   `json:"confidence_after"`
	Confirmed     *time.Time `json:"last_confirmed_at,omitempty"`
	ValidUntil    *time.Time `json:"valid_until,omitempty"`
	RecordedUntil *time.Time `json:"recorded_until,omitempty"`
}

func optionalTime(s *string) (*time.Time, error) {
	if s == nil {
		return nil, nil
	}
	t, err := time.Parse(time.RFC3339Nano, *s)
	if err != nil {
		return nil, ErrUnsafe
	}
	return &t, nil
}

// Intervals are half-open. A correction can replace a decision from a date
// before that decision first applied. Its predecessor then has an empty
// validity interval, but retains its original recording interval for replay.
func validEnd(start time.Time, end *time.Time) *time.Time {
	if end != nil && end.Before(start) {
		return &start
	}
	return end
}

func (s *Store) Timeline(ctx context.Context, id string, f Filter) ([]Evolution, error) {
	return s.timeline(ctx, id, f, false)
}

// ActiveTimeline applies visibility to the same SQLite read as the timeline.
// The local operator's Timeline may also inspect a retraction.
func (s *Store) ActiveTimeline(ctx context.Context, id string, f Filter) ([]Evolution, error) {
	return s.timeline(ctx, id, f, true)
}

func (s *Store) timeline(ctx context.Context, id string, f Filter, activeOnly bool) ([]Evolution, error) {
	if !ValidID(id) || !f.valid() || f.Q != "" || f.Deleted {
		return nil, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, `SELECT o.evidence_id,e.body,o.source,o.intent,o.kind,o.valid_at,o.recorded_at,o.action,o.reason,
 t.policy,coalesce(t.previous,''),coalesce(v.revision,0),t.confidence_before,t.confidence_after,t.confirmed_at,
 coalesce(l.valid_to,CASE WHEN o.reason='late_evidence' THEN prior.valid_at ELSE successor.valid_at END),coalesce(l.recorded_to,successor.recorded_at),
 coalesce(meta.subject,''),coalesce(meta.attribute,r.topic),coalesce(meta.is_json,0),
 (SELECT json_group_array(label) FROM evidence_entities WHERE evidence_id=o.evidence_id),
 CASE WHEN l.evidence_id IS NOT NULL THEN json_object('source_project_id',li.project_id,'version_id',l.version_id,
 'conversation_id',l.conversation_id,'message_id',l.message_id,'original_status',b.status,'original_evidence_count',b.evidence_count,
 'version_confidence',l.confidence,'original_salience',b.salience) END, o.reviewed, `+gateProjection+`
 FROM observations o
 LEFT JOIN gate_results g ON g.id=o.evidence_id
 LEFT JOIN proposal_intent i ON i.id=o.evidence_id
 LEFT JOIN legacy_sources l ON l.evidence_id=o.evidence_id AND l.record_id=o.record_id
 LEFT JOIN legacy_records b ON b.record_id=l.record_id
 LEFT JOIN legacy_import li ON li.singleton=1
 LEFT JOIN evidence_meta meta ON meta.id=o.evidence_id
 JOIN records r ON r.id=o.record_id
 JOIN decision_trace t ON t.seq=o.seq AND t.record_id=o.record_id AND t.evidence_id=o.evidence_id
 JOIN evidence e ON e.record_id=o.record_id AND e.id=o.evidence_id
 LEFT JOIN versions v ON v.record_id=o.record_id AND v.evidence_id=o.evidence_id
 LEFT JOIN observations prior ON prior.record_id=o.record_id AND prior.evidence_id=t.previous
 LEFT JOIN versions next ON next.record_id=o.record_id AND next.revision=v.revision+1
 LEFT JOIN observations successor ON successor.record_id=o.record_id AND successor.evidence_id=next.evidence_id
 WHERE r.id=? AND r.status='active' AND (?=0 OR EXISTS(SELECT 1 FROM current_memory WHERE id=r.id AND status='active'))
 ORDER BY o.seq DESC LIMIT ? OFFSET ?`, id, activeOnly, f.Limit, f.Offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Evolution{}
	for rows.Next() {
		var row Evolution
		var valid, recorded, entities string
		var confirmed, until, closed, origin, proposal *string
		if err := rows.Scan(&row.EvidenceID, &row.Value, &row.Source, &row.Intent, &row.Kind, &valid, &recorded, &row.Action, &row.Reason, &row.Policy, &row.Previous, &row.Revision, &row.Before, &row.After, &confirmed, &until, &closed, &row.Subject, &row.Attribute, &row.JSON, &entities, &origin, &row.Reviewed, &proposal); err != nil {
			return nil, err
		}
		if row.Proposal, err = decodeProposal(proposal); err != nil {
			return nil, err
		}
		if row.Proposal != nil && !row.Reviewed && row.Proposal.Intent == "" {
			row.Proposal.Intent = row.Intent
		}
		if origin != nil && json.Unmarshal([]byte(*origin), &row.Origin) != nil {
			return nil, ErrUnsafe
		}
		if err := json.Unmarshal([]byte(entities), &row.Entities); err != nil {
			return nil, ErrUnsafe
		}
		var ok bool
		if row.Trust, ok = admission.Source(row.Source); !ok {
			return nil, ErrUnsafe
		}
		if row.Valid, err = time.Parse(time.RFC3339Nano, valid); err != nil {
			return nil, ErrUnsafe
		}
		if row.Recorded, err = time.Parse(time.RFC3339Nano, recorded); err != nil {
			return nil, ErrUnsafe
		}
		if row.Confirmed, err = optionalTime(confirmed); err != nil {
			return nil, err
		}
		if row.ValidUntil, err = optionalTime(until); err != nil {
			return nil, err
		}
		row.ValidUntil = validEnd(row.Valid, row.ValidUntil)
		if row.RecordedUntil, err = optionalTime(closed); err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out) == 0 && f.Offset == 0 {
		return nil, ErrNotFound
	}
	return out, nil
}
