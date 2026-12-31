package memory

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"

	"github.com/google/uuid"
)

// OpenWorkspaceFile validates the database before exposing it to any caller.
// The workspace package verifies the private directory and file identities.
// Readers never create, upgrade or take an immediate writer lock.
func OpenWorkspaceFile(file, id string, readOnly bool) (*Store, error) {
	mode := "mode=rw&_txlock=immediate"
	if readOnly {
		mode = "mode=ro"
	}
	db, err := sql.Open("sqlite", fileURI(file, mode+"&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &Store{db: db, recordID: uuid.NewString}
	var version int
	if db.QueryRow("PRAGMA user_version").Scan(&version) != nil || version < 4 || version > schemaVersion ||
		db.QueryRow("SELECT name,id FROM project WHERE singleton=1").Scan(&s.Name, &s.ID) != nil ||
		!projectName.MatchString(s.Name) || !ValidID(id) || s.ID != id {
		db.Close()
		return nil, ErrUnsafe
	}
	if !readOnly && version < schemaVersion {
		if err = s.transaction(context.Background(), func(tx *sql.Tx) error {
			var current int
			var valid bool
			if err := tx.QueryRow("PRAGMA user_version").Scan(&current); err != nil || current < 4 || current > schemaVersion {
				return ErrUnsafe
			}
			if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM project WHERE singleton=1 AND id=? AND name=?)", id, s.Name).Scan(&valid); err != nil || !valid {
				return ErrUnsafe
			}
			return upgradeCurrent(tx, current)
		}); err != nil {
			db.Close()
			return nil, err
		}
	}
	return s, nil
}

// SnapshotLegacy never upgrades the original, even when recovering a v1-v3
// database. An empty expected ID requests a read-only identity preview.
func SnapshotLegacy(ctx context.Context, home, name, expected string) (string, string, error) {
	if !projectName.MatchString(name) || !filepath.IsAbs(home) {
		return "", "", ErrInvalid
	}
	file := filepath.Join(home, "project-"+name+".db")
	db, err := sql.Open("sqlite", fileURI(file, "mode=ro"))
	if err != nil {
		return "", "", err
	}
	defer db.Close()
	var id string
	if db.QueryRowContext(ctx, "SELECT id FROM project WHERE singleton=1 AND name=?", name).Scan(&id) != nil || !ValidID(id) {
		return "", "", ErrUnsafe
	}
	if expected == "" {
		return id, "", nil
	}
	if expected != id {
		return "", "", ErrConflict
	}
	dir, err := os.MkdirTemp(home, "workspace-backup-")
	if err != nil {
		return "", "", err
	}
	keep := false
	defer func() {
		if !keep {
			os.RemoveAll(dir)
		}
	}()
	dest := filepath.Join(dir, filepath.Base(file))
	f, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", "", err
	}
	if err = f.Close(); err != nil {
		return "", "", err
	}
	if _, err = db.ExecContext(ctx, "VACUUM INTO ?", dest); err != nil {
		return "", "", err
	}
	snapshot, err := Open(dir, name, false)
	if err != nil {
		return "", "", err
	}
	defer snapshot.Close()
	if snapshot.ID != expected {
		return "", "", ErrConflict
	}
	if err = snapshot.checkCopy(ctx, dest); err != nil {
		return "", "", err
	}
	keep = true
	return id, dir, nil
}
