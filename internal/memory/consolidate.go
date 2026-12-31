package memory

import (
	"context"
	"database/sql"
	"time"

	"github.com/sunerien/mnemic/internal/memory/resolution"
)

type Consolidation struct {
	Committed       bool `json:"committed"`
	ProfileChanged  bool `json:"profile_changed"`
	ProfileRevision int  `json:"profile_revision"`
	Members         int  `json:"members"`
	Expired         int  `json:"expired"`
	Corroborated    int  `json:"corroborated"`
	More            bool `json:"more"`
}

// Consolidate is a bounded one-shot job. It never transmits data, runs a model,
// publishes a proposal as a new fact or approves an explicit retain override.
func (s *Store) Consolidate(ctx context.Context, confirm bool) (Consolidation, error) {
	out := Consolidation{Committed: confirm}
	err := s.transaction(ctx, func(tx *sql.Tx) error {
		if err := sweep(tx, time.Now().UTC(), &out); err != nil {
			return err
		}
		return compileProfile(tx, &out)
	})
	if err != nil {
		return Consolidation{}, err
	}
	return out, nil
}

type candidateAction struct {
	id, record string
	*Proposal
	first, expired bool
}

const proposalTTL = 7 * 24 * time.Hour

// Only same-value, same-representation, newer published evidence is allowed
// to act as a second witness. We never promote based on a topic match alone.
// Pre-v4 proposals with no preserved intent are eligible only for expiry.
func sweep(tx *sql.Tx, at time.Time, out *Consolidation) error {
	rows, err := tx.Query(`WITH waiting(id,topic,body,received,first) AS (
 SELECT id,topic,body,received,1 FROM proposals
 UNION ALL SELECT p.id,r.topic,e.body,e.received,0 FROM pending p
 JOIN records r ON r.id=p.record_id JOIN evidence e ON e.record_id=p.record_id AND e.id=p.id
 WHERE p.state='pending'
 )
 SELECT w.id,w.first,w.received,` + gateProjection + `,
 coalesce(m.id,''),coalesce(o.recorded_at,''),coalesce(meta.is_json,0)=coalesce(other.is_json,0)
 FROM waiting w JOIN gate_results g ON g.id=w.id
 LEFT JOIN proposal_intent i ON i.id=w.id
 LEFT JOIN current_memory m ON m.topic=w.topic AND m.status='active' AND m.body=w.body AND m.evidence_id<>w.id
 LEFT JOIN observations o ON o.record_id=m.id AND o.evidence_id=m.evidence_id
 LEFT JOIN evidence_meta meta ON meta.id=w.id
 LEFT JOIN evidence_meta other ON other.id=m.evidence_id
 ORDER BY w.id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	var actions []candidateAction
	for rows.Next() {
		var a candidateAction
		var raw, recorded, receivedAt string
		var same bool
		if err = rows.Scan(&a.id, &a.first, &receivedAt, &raw, &a.record, &recorded, &same); err != nil {
			return err
		}
		a.Proposal, err = decodeProposal(&raw)
		if err != nil {
			return err
		}
		received, err := time.Parse(time.RFC3339Nano, receivedAt)
		if err != nil {
			return ErrUnsafe
		}
		a.expired = at.After(received.Add(proposalTTL))
		if !a.expired {
			if a.Score.ReviewOnly || !same || a.Intent == "" || a.record == "" {
				continue
			}
			witness, err := time.Parse(time.RFC3339Nano, recorded)
			if err != nil {
				return ErrUnsafe
			}
			if !witness.After(received) || a.Score.Action != "PENDING" || a.Score.Confidence+.2 < .6 || a.Score.Specificity < .5 {
				continue
			}
		}
		if len(actions) == 100 {
			out.More = true
			break
		}
		actions = append(actions, a)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}
	for _, a := range actions {
		if a.expired {
			out.Expired++
		} else {
			out.Corroborated++
		}
		if out.Committed {
			if err := a.apply(tx); err != nil {
				return err
			}
		}
	}
	return nil
}

func (a candidateAction) apply(tx *sql.Tx) error {
	state, outcome := "rejected", "expired"
	if !a.expired {
		state, outcome = "accepted", "corroborated"
		if a.first {
			if err := change(tx, "INSERT INTO evidence SELECT id,?,body,received FROM proposals WHERE id=?", a.record, a.id); err != nil {
				return err
			}
		}
		event := resolution.Event{Valid: a.Valid, Source: a.Source, Intent: a.Intent}
		if err := recordEvent(tx, a.record, a.id, event, a.Kind, a.Score.Importance, resolution.Decision{Action: "strengthen", Reason: "corroborated"}, false); err != nil {
			return err
		}
	}
	if a.first {
		if err := change(tx, "DELETE FROM proposals WHERE id=?", a.id); err != nil {
			return err
		}
		if a.expired {
			if _, err := tx.Exec("DELETE FROM evidence_meta WHERE id=?", a.id); err != nil {
				return err
			}
		}
	} else if err := change(tx, "UPDATE pending SET state=? WHERE id=? AND state='pending'", state, a.id); err != nil {
		return err
	}
	return audit(tx, "review", outcome, a.id)
}
