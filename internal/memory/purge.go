package memory

import (
	"context"
	"database/sql"
	"errors"
)

// Purge removes the evidence graph, not older backups or residual disk pages.
// References in ID-only audit entries and profile publications remain inert.
func (s *Store) Purge(ctx context.Context, id string, confirm bool) error {
	if !confirm {
		return ErrConfirm
	}
	if !ValidID(id) {
		return ErrInvalid
	}
	return s.transaction(ctx, func(tx *sql.Tx) error {
		var state string
		err := tx.QueryRow("SELECT status FROM records WHERE id=?", id).Scan(&state)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if state != "deleted" {
			return ErrConflict
		}
		const ids = " IN (SELECT id FROM evidence WHERE record_id=?)"
		for _, q := range []string{
			"INSERT INTO retired_event_ids SELECT event_id FROM event_receipts WHERE json_extract(receipt,'$.evidence_id')" + ids,
			"DELETE FROM event_receipts WHERE json_extract(receipt,'$.evidence_id')" + ids,
			"DELETE FROM search WHERE record_id=?",
			"DELETE FROM memory_vectors WHERE record_id=?",
			"DELETE FROM reinforcement WHERE evidence_id" + ids,
			"DELETE FROM evidence_meta WHERE id" + ids,
			"DELETE FROM gate_results WHERE id" + ids,
			"DELETE FROM decision_trace WHERE record_id=?",
			"DELETE FROM pending WHERE record_id=?",
			"DELETE FROM versions WHERE record_id=?",
			"DELETE FROM observations WHERE record_id=?",
			"DELETE FROM evidence WHERE record_id=?",
		} {
			if _, err = tx.Exec(q, id); err != nil {
				return err
			}
		}
		if err := change(tx, "DELETE FROM records WHERE id=? AND status='deleted'", id); err != nil {
			return err
		}
		return audit(tx, "purge", "completed", id)
	})
}
