package memory

import (
	"context"
	"database/sql"
	"errors"

	"github.com/sunerien/mnemic/internal/memory/admission"
)

type Receipt struct {
	ProjectID  string     `json:"project_id"`
	EvidenceID string     `json:"evidence_id"`
	Decisions  []Decision `json:"decisions"`
}

type Decision struct {
	Duplicate bool             `json:"duplicate,omitempty"`
	Gate      *admission.Score `json:"gate,omitempty"`
	Decision  string           `json:"decision"`
	Route     string           `json:"route,omitempty"`
	BeliefID  string           `json:"belief_id,omitempty"`
	PendingID string           `json:"pending_id,omitempty"`
}

func (s *Store) Retain(ctx context.Context, text, key string, confirm bool) (Receipt, error) {
	if !confirm {
		return Receipt{}, s.Deny(ctx, "retain")
	}
	return s.save(ctx, explicitFact(text, key), "USER_EXPLICIT", true)
}

func explicitFact(text, key string) Candidate {
	return Candidate{Key: key, Intent: "ASSERT", Input: admission.Input{Value: text, Kind: "fact", Importance: 1, Confidence: 1}}
}

func publish(tx *sql.Tx, id, eid string, rev int) error {
	if _, err := tx.Exec("INSERT INTO versions VALUES(?,?,?,?)", id, rev, eid, now()); err != nil {
		return err
	}
	return reindex(tx, id)
}

func (s *Store) Review(ctx context.Context, id string, accept, confirm bool) error {
	if !confirm {
		return s.Deny(ctx, "review")
	}
	if !ValidID(id) {
		return ErrInvalid
	}
	return s.transaction(ctx, func(tx *sql.Tx) error { return s.review(tx, id, accept) })
}

func (s *Store) review(tx *sql.Tx, id string, accept bool) error {
	var record string
	var rev int
	err := tx.QueryRow("SELECT record_id,base_revision FROM pending WHERE id=? AND state='pending'", id).Scan(&record, &rev)
	if errors.Is(err, sql.ErrNoRows) {
		return s.reviewFirst(tx, id, accept)
	}
	if err != nil {
		return err
	}
	state := "rejected"
	if accept {
		state = "accepted"
		if err = change(tx, "UPDATE records SET revision=revision+1 WHERE id=? AND revision=? AND status='active'", record, rev); err != nil {
			return err
		}
		if err = approve(tx, record, id, rev+1); err != nil {
			return err
		}
	}
	if err = change(tx, "UPDATE pending SET state=? WHERE id=? AND state='pending'", state, id); err != nil {
		return err
	}
	return audit(tx, "review", state, id)
}

func change(tx *sql.Tx, query string, args ...any) error {
	result, err := tx.Exec(query, args...)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrConflict
	}
	return nil
}

type Status struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

func (s *Store) SetDeleted(ctx context.Context, id string, deleted, confirm bool) (Status, error) {
	action, _, to := deletion(deleted)
	if !confirm {
		return Status{}, s.Deny(ctx, action)
	}
	if !ValidID(id) {
		return Status{}, ErrInvalid
	}
	err := s.transaction(ctx, func(tx *sql.Tx) error { return setDeleted(tx, id, deleted) })
	if err != nil {
		return Status{}, err
	}
	return Status{id, to}, nil
}

func deletion(deleted bool) (action, from, to string) {
	action, from, to = "delete_memory", "active", "deleted"
	if !deleted {
		action, from, to = "restore", to, from
	}
	return action, from, to
}

func setDeleted(tx *sql.Tx, id string, deleted bool) error {
	action, from, to := deletion(deleted)
	err := change(tx, "UPDATE records SET status=? WHERE id=? AND status=? AND id IN (SELECT id FROM current_memory WHERE status<>'retracted') AND NOT EXISTS (SELECT 1 FROM legacy_records l WHERE l.record_id=records.id AND l.status NOT IN ('active','deleted'))", to, id, from)
	if errors.Is(err, ErrConflict) {
		var exists int
		qerr := tx.QueryRow("SELECT 1 FROM records WHERE id=?", id).Scan(&exists)
		if errors.Is(qerr, sql.ErrNoRows) {
			return ErrNotFound
		}
		if qerr != nil {
			return qerr
		}
	}
	if err != nil {
		return err
	}
	if deleted {
		if err = rejectOutstanding(tx, id); err != nil {
			return err
		}
	}
	if err = reindex(tx, id); err != nil {
		return err
	}
	return audit(tx, action, to, id)
}
