package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/sunerien/mnemic/internal/memory/admission"
	"github.com/sunerien/mnemic/internal/memory/resolution"
)

// Zero cutoffs include all valid or recorded times. Replays never change records.
type Window struct {
	ValidAt, KnownAt time.Time
	WithoutAuthority bool
}

type Observation struct {
	resolution.Event
	EvidenceID string    `json:"evidence_id"`
	Recorded   time.Time `json:"recorded_at"`
	admission.Trust
}

type Step struct {
	EvidenceID string `json:"evidence_id"`
	resolution.Decision
}

type ReplayResult struct {
	Selected *Observation `json:"selected"`
	Steps    []Step       `json:"steps"`
}

func (s *Store) Replay(ctx context.Context, id string, w Window) (ReplayResult, error) {
	return s.replayAt(ctx, id, w, false)
}
func (s *Store) ReplayActive(ctx context.Context, id string, w Window) (ReplayResult, error) {
	return s.replayAt(ctx, id, w, true)
}
func (s *Store) replayAt(ctx context.Context, id string, w Window, activeOnly bool) (ReplayResult, error) {
	if !ValidID(id) {
		return ReplayResult{}, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, `SELECT o.evidence_id,o.source,o.intent,o.valid_at,o.recorded_at,e.body,o.reviewed,coalesce(j.is_json,0),l.version_id,l.valid_to,l.recorded_to
 FROM observations o JOIN records r ON r.id=o.record_id
 JOIN evidence e ON e.id=o.evidence_id AND e.record_id=r.id
 LEFT JOIN evidence_meta j ON j.id=o.evidence_id
 LEFT JOIN legacy_sources l ON l.evidence_id=o.evidence_id AND l.record_id=r.id
 WHERE r.id=? AND r.status='active' AND (?=0 OR EXISTS (SELECT 1 FROM current_memory WHERE id=r.id AND status='active'))
 ORDER BY o.seq LIMIT 201`, id, activeOnly)
	if err != nil {
		return ReplayResult{}, err
	}
	defer rows.Close()
	return replay(rows, w)
}

func replay(rows *sql.Rows, w Window) (ReplayResult, error) {
	out := ReplayResult{Steps: []Step{}}
	var empty ReplayResult
	var current *Observation
	count, total := 0, 0
	for rows.Next() {
		var in Observation
		var valid, recorded string
		var reviewed bool
		var imported, validTo, recordedTo *string
		if err := rows.Scan(&in.EvidenceID, &in.Source, &in.Intent, &valid, &recorded, &in.Value, &reviewed, &in.JSON, &imported, &validTo, &recordedTo); err != nil {
			return empty, err
		}
		count++
		b, _ := json.Marshal(in.Value)
		total += len(b)
		if count > 200 || len(b) > 16384 || total > 65536 {
			return empty, ErrReplayLimit
		}
		var err error
		if in.Valid, err = time.Parse(time.RFC3339Nano, valid); err != nil {
			return empty, ErrUnsafe
		}
		if in.Recorded, err = time.Parse(time.RFC3339Nano, recorded); err != nil {
			return empty, ErrUnsafe
		}
		var ok bool
		if in.Trust, ok = admission.Source(in.Source); !ok || !ValidID(in.EvidenceID) {
			return empty, ErrUnsafe
		}
		if !w.ValidAt.IsZero() && in.Valid.After(w.ValidAt) || !w.KnownAt.IsZero() && in.Recorded.After(w.KnownAt) {
			continue
		}
		if imported != nil {
			// Preserve the recorded winner. Missing historical observations make
			// counterfactual re-arbitration of imported rows unsound.
			until, err := optionalTime(validTo)
			if err != nil {
				return empty, err
			}
			closed, err := optionalTime(recordedTo)
			if err != nil {
				return empty, err
			}
			if !w.ValidAt.IsZero() && until != nil && !w.ValidAt.Before(*until) {
				continue
			}
			if !w.KnownAt.IsZero() && closed != nil && !w.KnownAt.Before(*closed) {
				continue
			}
			if closed == nil && until != nil && (w.ValidAt.IsZero() || current != nil) {
				continue
			}
			if w.KnownAt.IsZero() && w.ValidAt.IsZero() && closed != nil {
				continue
			}
			action := "create"
			if current != nil {
				action = "supersede"
			}
			out.Steps = append(out.Steps, Step{in.EvidenceID, resolution.Decision{Action: action, Reason: "imported_interval"}})
			current = &in
			continue
		}
		var prev *resolution.Event
		if current != nil {
			prev = &current.Event
		}
		d, err := resolution.Decide(prev, in.Event, !w.WithoutAuthority)
		if err != nil {
			return empty, ErrUnsafe
		}
		// A confirmed local override may shorten an earlier value. Preserve the
		// operator's exact decision even when the heuristic says "equivalent".
		if reviewed && current != nil {
			d = resolution.Decision{Action: "supersede", Reason: "review"}
		}
		out.Steps = append(out.Steps, Step{in.EvidenceID, d})
		if d.Replaces() {
			current = &in
		}
	}
	if err := rows.Err(); err != nil {
		return empty, err
	}
	if count == 0 {
		return empty, ErrNotFound
	}
	if current != nil && current.Intent != "RETRACT" {
		out.Selected = current
	}
	return out, nil
}
