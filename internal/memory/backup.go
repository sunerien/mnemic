package memory

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/google/uuid"
)

type Snapshot struct {
	ID        string `json:"snapshot_id"`
	ProjectID string `json:"project_id"`
	Version   int    `json:"schema_version"`
	Bytes     int64  `json:"bytes"`
}

// Backup produces a standalone consistent SQLite file. Only the local operator
// can choose a destination. Never reuse a directory or replace an existing file.
func (s *Store) Backup(ctx context.Context, dir string, confirm bool) (Snapshot, error) {
	var empty Snapshot
	if !confirm {
		return empty, ErrConfirm
	}
	if !filepath.IsAbs(dir) || dir != filepath.Clean(dir) {
		return empty, ErrInvalid
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		return empty, err
	}
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(dir)
		}
	}()
	stage, err := os.CreateTemp(dir, ".snapshot-*")
	if err != nil {
		return empty, err
	}
	file := stage.Name()
	defer os.Remove(file)
	if err = stage.Close(); err != nil {
		return empty, err
	}
	if _, err = s.db.ExecContext(ctx, "VACUUM INTO ?", file); err != nil {
		return empty, err
	}
	if err = s.checkCopy(ctx, file); err != nil {
		return empty, err
	}
	st, err := os.Lstat(file)
	if err != nil || !st.Mode().IsRegular() || !private(st) || st.Size() == 0 {
		return empty, ErrUnsafe
	}
	r := Snapshot{uuid.NewString(), s.ID, schemaVersion, st.Size()}
	// The filesystem and the live database do not share a transaction. A
	// "prepared" entry records verification, never a claim that delivery succeeded.
	if err = s.transaction(ctx, func(tx *sql.Tx) error { return audit(tx, "backup", "prepared", r.ID) }); err != nil {
		return empty, err
	}
	if err = os.Link(file, filepath.Join(dir, "project-"+s.Name+".db")); err != nil {
		return empty, err
	}
	keep = true
	return r, nil
}

func (s *Store) checkCopy(ctx context.Context, file string) (err error) {
	db, err := sql.Open("sqlite", fileURI(file, "mode=ro"))
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, db.Close()) }()
	var version int
	var name, id, ok string
	var invalid bool
	for _, q := range []struct {
		stmt string
		dest []any
	}{
		{"PRAGMA user_version", []any{&version}},
		{"SELECT name,id FROM project WHERE singleton=1", []any{&name, &id}},
		{"PRAGMA integrity_check", []any{&ok}},
		{"SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)", []any{&invalid}},
	} {
		if err = db.QueryRowContext(ctx, q.stmt).Scan(q.dest...); err != nil {
			return err
		}
	}
	if version != schemaVersion || name != s.Name || id != s.ID || ok != "ok" || invalid {
		return ErrUnsafe
	}
	return nil
}

type AuditEvent struct {
	Action  string    `json:"action"`
	Outcome string    `json:"outcome"`
	Target  string    `json:"target_id,omitempty"`
	At      time.Time `json:"at"`
}

func (e AuditEvent) valid() bool {
	if e.Target != "" && !ValidID(e.Target) || e.At.IsZero() {
		return false
	}
	switch e.Action {
	case "retain", "delete_memory", "restore", "review", "extract", "reinforce", "profile", "purge", "import", "backup", "retention", "link", "unlink":
	default:
		return false
	}
	switch e.Outcome {
	case "denied", "skipped", "pending", "created", "merged", "create", "extend", "strengthen", "weaken", "ignore", "supersede", "retract", "accepted", "rejected", "corroborated", "expired", "deleted", "active", "boosted", "included", "excluded", "published", "completed", "prepared", "updated":
		return true
	}
	return false
}
func (s *Store) Audit(ctx context.Context, f Filter) ([]AuditEvent, error) {
	if !f.valid() || f.Deleted || f.Q != "" {
		return nil, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, "SELECT action,outcome,coalesce(target,''),at FROM audit ORDER BY rowid DESC LIMIT ? OFFSET ?", f.Limit, f.Offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AuditEvent{}
	for rows.Next() {
		var e AuditEvent
		var raw string
		if err := rows.Scan(&e.Action, &e.Outcome, &e.Target, &raw); err != nil {
			return nil, err
		}
		e.At, err = time.Parse(time.RFC3339Nano, raw)
		if err != nil || !e.valid() {
			return nil, ErrUnsafe
		}
		out = append(out, e)
	}
	return out, rows.Err()
}
