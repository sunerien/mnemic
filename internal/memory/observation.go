package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/sunerien/mnemic/internal/memory/admission"
	"github.com/sunerien/mnemic/internal/memory/resolution"
)

type Candidate struct {
	reviewOnly bool // set exclusively by the locally authorized draft path
	admission.Input
	Subject  string    `json:"subject,omitempty"`
	Entities []string  `json:"entities,omitempty"`
	JSON     bool      `json:"json,omitempty"`
	EventID  string    `json:"event_id,omitempty"`
	Key      string    `json:"key"`
	Intent   string    `json:"intent"`
	Valid    time.Time `json:"valid_at"`
}

type current struct {
	id, status string
	revision   int
	event      resolution.Event
}

func lookup(tx *sql.Tx, key, value string) (current, error) {
	var c current
	var at string
	err := tx.QueryRow(`SELECT r.id,r.status,r.revision,r.body,o.source,o.intent,o.valid_at,coalesce(j.is_json,0)
 FROM current_memory r JOIN observations o ON o.evidence_id=r.evidence_id
 LEFT JOIN evidence_meta j ON j.id=r.evidence_id
 WHERE r.topic=? AND (r.topic<>'' OR r.body=?)`, key, value).Scan(&c.id, &c.status, &c.revision, &c.event.Value, &c.event.Source, &c.event.Intent, &at, &c.event.JSON)
	if errors.Is(err, sql.ErrNoRows) {
		return current{}, nil
	}
	if err != nil {
		return current{}, err
	}
	if c.status == "deleted" {
		return current{}, ErrDeleted
	}
	c.event.Valid, err = time.Parse(time.RFC3339Nano, at)
	return c, err
}

// Observe accepts a typed candidate. Only a trusted local adapter chooses source.
// The MCP retain tool has no authority, intent or scoring arguments.
func (s *Store) Observe(ctx context.Context, c Candidate, source string, confirm bool) (Receipt, error) {
	if !confirm {
		return Receipt{}, s.Deny(ctx, "retain")
	}
	return s.save(ctx, c, source, false)
}

func (s *Store) save(ctx context.Context, c Candidate, source string, explicit bool) (Receipt, error) {
	if c.Kind == "experience" && source != "TOOL_OBSERVATION" {
		return Receipt{}, ErrInvalid
	}
	if !validText(c.Value, 8192) || (!explicit || c.Key != "") && !validText(c.Key, 128) {
		return Receipt{}, ErrInvalid
	}
	if secret.MatchString(c.Value) || secret.MatchString(c.Key) {
		return Receipt{}, ErrSecret
	}
	c.Value = strings.TrimSpace(c.Value)
	c.Key = strings.ToLower(strings.TrimSpace(c.Key))
	if err := c.prepare(); err != nil {
		return Receipt{}, err
	}
	if !c.Valid.IsZero() && (c.Valid.UTC().Year() < 1 || c.Valid.UTC().Year() > 9999) {
		return Receipt{}, ErrInvalid
	}
	var receipt Receipt
	err := s.transaction(ctx, func(tx *sql.Tx) error {
		var err error
		receipt, err = s.deliver(tx, c, source, explicit)
		return err
	})
	if err != nil {
		return Receipt{}, err
	}
	return receipt, nil
}

func (s *Store) ingest(tx *sql.Tx, c Candidate, source string, explicit bool) (Receipt, error) {
	var empty Receipt
	prev, err := lookup(tx, c.Key, c.Value)
	if err != nil {
		return empty, err
	}
	fresh := prev.id == ""
	if prev.status == "retracted" && explicit {
		return empty, ErrConflict
	}
	if c.Valid.IsZero() {
		c.Valid = time.Now().UTC()
	}
	event := resolution.Event{JSON: c.JSON, Value: c.Value, Source: source, Intent: c.Intent, Valid: c.Valid}
	var current *resolution.Event
	if !fresh {
		current = &prev.event
	}
	relation, err := resolution.Decide(current, event, !s.controls.DisableAuthority)
	if err != nil || fresh && c.Intent == "RETRACT" {
		return empty, ErrInvalid
	}
	eid, at := uuid.NewString(), now()
	d := Decision{Decision: "WRITE", Route: relation.Action, BeliefID: prev.id}
	if explicit {
		if fresh {
			d.Route = "created"
		} else if !prev.event.JSON && prev.event.Value == c.Value {
			d.Route = "merged"
		} else {
			d.Decision = "PENDING"
		}
	} else if s.controls.DisableGate {
		if c.reviewOnly {
			return empty, ErrConflict
		}
		if err := admission.Validate(c.Input); err != nil {
			return empty, ErrInvalid
		}
	} else {
		score, err := admission.Evaluate(c.Input, !fresh)
		if err != nil {
			return empty, ErrInvalid
		}
		d.Gate = &score
		d.Decision = score.Action
		if c.reviewOnly {
			if d.Decision != "PENDING" {
				return empty, ErrConflict
			}
			score.ReviewOnly = true
		}
		// Substring containment also matches negations. An inferred or lower
		// authority extension must not silently replace a confirmed fact.
		if !fresh && d.Decision == "WRITE" && relation.Action == "extend" {
			before, _ := admission.Source(prev.event.Source)
			incoming, _ := admission.Source(source)
			if source == "AGENT_INFERENCE" || incoming.Authority < before.Authority {
				d.Decision = "PENDING"
			}
		}
		if c.Intent == "RETRACT" && d.Decision != "WRITE" {
			return empty, ErrInvalid
		}
		if d.Decision == "SKIP" {
			d.Route = ""
			d.BeliefID = ""
			return Receipt{s.ID, "", []Decision{d}}, audit(tx, "retain", "skipped", "")
		}
		data, err := json.Marshal(score)
		if err != nil {
			return empty, err
		}
		if _, err = tx.Exec("INSERT INTO gate_results VALUES(?,?,?,?,?)", eid, source, c.Kind, c.Valid.UTC().Format(time.RFC3339Nano), string(data)); err != nil {
			return empty, err
		}
	}
	if err = saveMeta(tx, eid, c); err != nil {
		return empty, err
	}
	if d.Decision == "PENDING" {
		d.Route = ""
		d.BeliefID = ""
		d.PendingID = eid
		if !explicit {
			if _, err = tx.Exec("INSERT INTO proposal_intent VALUES(?,?)", eid, c.Intent); err != nil {
				return empty, err
			}
		}
		if fresh {
			_, err = tx.Exec("INSERT INTO proposals VALUES(?,?,?,?)", eid, c.Key, c.Value, at)
		} else {
			if _, err = tx.Exec("INSERT INTO evidence VALUES(?,?,?,?)", eid, prev.id, c.Value, at); err == nil {
				_, err = tx.Exec("INSERT INTO pending VALUES(?,?,?,'pending')", eid, prev.id, prev.revision)
			}
		}
		if err != nil {
			return empty, err
		}
		return Receipt{s.ID, eid, []Decision{d}}, audit(tx, "retain", "pending", eid)
	}
	if fresh {
		prev.id = s.recordID()
		d.BeliefID = prev.id
		if _, err = tx.Exec("INSERT INTO records VALUES(?,?,1,'active',?)", prev.id, c.Key, at); err != nil {
			return empty, err
		}
	}
	if _, err = tx.Exec("INSERT INTO evidence VALUES(?,?,?,?)", eid, prev.id, c.Value, at); err != nil {
		return empty, err
	}
	if err = recordEvent(tx, prev.id, eid, event, c.Kind, c.Importance, relation, false); err != nil {
		return empty, err
	}
	if relation.Replaces() {
		if !fresh {
			if err = change(tx, "UPDATE records SET revision=revision+1 WHERE id=? AND revision=?", prev.id, prev.revision); err != nil {
				return empty, err
			}
		}
		if err = publish(tx, prev.id, eid, prev.revision+1); err != nil {
			return empty, err
		}
		if relation.Action == "retract" {
			if err = rejectOutstanding(tx, prev.id); err != nil {
				return empty, err
			}
		}
	}
	return Receipt{s.ID, eid, []Decision{d}}, audit(tx, "retain", d.Route, eid)
}

func recordEvent(tx *sql.Tx, id, eid string, e resolution.Event, kind string, importance float64, d resolution.Decision, reviewed bool) error {
	res, err := tx.Exec(`INSERT INTO observations(record_id,evidence_id,source,intent,valid_at,recorded_at,kind,importance,action,reason,reviewed)
 VALUES(?,?,?,?,?,?,?,?,?,?,?)`, id, eid, e.Source, e.Intent, e.Valid.UTC().Format(time.RFC3339Nano), now(), kind, importance, d.Action, d.Reason, reviewed)
	if err != nil {
		return err
	}
	seq, err := res.LastInsertId()
	if err != nil {
		return err
	}
	return traceDecision(tx, seq, policyVersion)
}

func rejectOutstanding(tx *sql.Tx, id string) error {
	if _, err := tx.Exec("DELETE FROM evidence_meta WHERE id IN (SELECT id FROM proposals WHERE topic=(SELECT topic FROM records WHERE id=?))", id); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM proposals WHERE topic=(SELECT topic FROM records WHERE id=?)", id); err != nil {
		return err
	}
	_, err := tx.Exec("UPDATE pending SET state='rejected' WHERE record_id=? AND state='pending'", id)
	return err
}

func approve(tx *sql.Tx, id, eid string, rev int) error {
	var raw string
	err := tx.QueryRow(`SELECT `+gateProjection+` FROM gate_results g
 LEFT JOIN proposal_intent i ON i.id=g.id WHERE g.id=?`, eid).Scan(&raw)
	kind, valid, importance := "fact", time.Now().UTC(), 1.0
	switch {
	case err == nil:
		p, err := decodeProposal(&raw)
		if err != nil {
			return err
		}
		kind, valid, importance = p.Kind, p.Valid, p.Score.Importance
	case errors.Is(err, sql.ErrNoRows):
		// Only explicit updates to an existing record can lack a gate score.
		if rev == 1 {
			return ErrUnsafe
		}
		// A text-only human correction carries the published policy type
		// forward. A scored proposal supplies its own explicit type instead.
		if err = tx.QueryRow(`SELECT o.kind FROM versions v JOIN observations o
 ON o.record_id=v.record_id AND o.evidence_id=v.evidence_id
 WHERE v.record_id=? AND v.revision=?`, id, rev-1).Scan(&kind); err != nil {
			return err
		}
	default:
		return err
	}
	event := resolution.Event{Source: "USER_CORRECTION", Intent: "CORRECT", Valid: valid}
	d := resolution.Decision{Action: "supersede", Reason: "review"}
	if rev == 1 {
		d.Action = "create"
	}
	if err = recordEvent(tx, id, eid, event, kind, importance, d, true); err != nil {
		return err
	}
	return publish(tx, id, eid, rev)
}

func (s *Store) reviewFirst(tx *sql.Tx, eid string, accept bool) error {
	var key, value, received string
	err := tx.QueryRow("SELECT topic,body,received FROM proposals WHERE id=?", eid).Scan(&key, &value, &received)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	state := "rejected"
	if accept {
		state = "accepted"
		c, err := lookup(tx, key, value)
		if err != nil {
			return err
		}
		if c.id != "" {
			return ErrConflict
		}
		id := s.recordID()
		if _, err = tx.Exec("INSERT INTO records VALUES(?,?,1,'active',?)", id, key, now()); err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT INTO evidence VALUES(?,?,?,?)", eid, id, value, received); err != nil {
			return err
		}
		if err = approve(tx, id, eid, 1); err != nil {
			return err
		}
	}
	if !accept {
		if _, err = tx.Exec("DELETE FROM evidence_meta WHERE id=?", eid); err != nil {
			return err
		}
	}
	if err = change(tx, "DELETE FROM proposals WHERE id=?", eid); err != nil {
		return err
	}
	return audit(tx, "review", state, eid)
}
