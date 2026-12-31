package memory

import (
	"context"
	"database/sql"

	"github.com/sunerien/mnemic/internal/retrieval"
)

type RetentionState struct {
	Revision  int64            `json:"revision"`
	Defaults  retrieval.Policy `json:"defaults"`
	Effective retrieval.Policy `json:"effective"`
}

type policyReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func readRetention(ctx context.Context, db policyReader) (RetentionState, error) {
	state := RetentionState{Defaults: retrieval.DefaultPolicy()}
	p := &state.Effective
	if err := db.QueryRowContext(ctx, "SELECT revision,constraint_days,decision_days,preference_days,progress_days FROM retention_policy WHERE singleton=1").Scan(&state.Revision, &p.Constraint, &p.Decision, &p.Preference, &p.Progress); err != nil {
		return RetentionState{}, err
	}
	if state.Revision < 0 || state.Revision > 9007199254740991 || !p.Valid() {
		return RetentionState{}, ErrUnsafe
	}
	return state, nil
}

func (s *Store) Retention(ctx context.Context) (RetentionState, error) {
	// Another process may upgrade a v4 workspace while a viewer stays open.
	var version int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil || version < 4 || version > schemaVersion {
		return RetentionState{}, ErrUnsafe
	}
	if version == 4 {
		return RetentionState{Defaults: retrieval.DefaultPolicy(), Effective: retrieval.DefaultPolicy()}, nil
	}
	return readRetention(ctx, s.db)
}

func (s *Store) SetRetention(ctx context.Context, revision int64, p retrieval.Policy, confirm bool) (RetentionState, error) {
	if !confirm {
		return RetentionState{}, ErrConfirm
	}
	if !p.Valid() || revision < 0 {
		return RetentionState{}, ErrInvalid
	}
	var saved RetentionState
	err := s.transaction(ctx, func(tx *sql.Tx) error {
		current, err := readRetention(ctx, tx)
		if err != nil {
			return err
		}
		if revision != current.Revision {
			return ErrConflict
		}
		if current.Effective == p {
			saved = current
			return nil
		}
		if revision == 9007199254740991 {
			return ErrConflict
		}
		if err = change(tx, `UPDATE retention_policy SET revision=revision+1,constraint_days=?,decision_days=?,preference_days=?,progress_days=? WHERE revision=? AND singleton=1`, p.Constraint, p.Decision, p.Preference, p.Progress, revision); err != nil {
			return err
		}
		if err = audit(tx, "retention", "updated", s.ID); err != nil {
			return err
		}
		saved, err = readRetention(ctx, tx)
		return err
	})
	if err != nil {
		return RetentionState{}, err
	}
	return saved, nil
}
