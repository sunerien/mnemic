// Package memory owns the project database and all admission and revision rules.
package memory

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	_ "modernc.org/sqlite"
)

var (
	ErrReplayLimit   = errors.New("replay exceeds observation or byte limit")
	ErrUninitialized = errors.New("project not initialized")
	ErrInvalid       = errors.New("invalid input")
	ErrConfirm       = errors.New("confirmation required")
	ErrSecret        = errors.New("possible secret")
	ErrNotFound      = errors.New("not found")
	ErrConflict      = errors.New("state changed")
	ErrDeleted       = errors.New("restore deleted memory first")
	ErrUnsafe        = errors.New("unsafe storage path or database")
	projectName      = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,63}$`)
	secret           = regexp.MustCompile(`(?i)(?:\b(?:gh[pousr]_|github_pat_)[a-z0-9_]{20,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bsk-[a-z0-9_-]{16,}|(?:password|passwd|pwd|api[_-]?key|access[_-]?token)\s*[:=]\s*\S+|bearer\s+[a-z0-9._~+/-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)`)
)

//go:embed schema.sql
var schema string

//go:embed v2.sql
var v2 string

//go:embed v3.sql
var v3 string

//go:embed v4.sql
var v4 string

//go:embed v5.sql
var v5 string

//go:embed v6.sql
var v6 string

const schemaVersion = 6

type Store struct {
	recordID func() string
	controls Controls
	db       *sql.DB
	ID       string
	Name     string
}

func (s *Store) Close() error { return s.db.Close() }
func now() string             { return time.Now().UTC().Format(time.RFC3339Nano) }
func ValidID(id string) bool  { u, err := uuid.Parse(id); return err == nil && u.String() == id }

func validText(s string, max int) bool {
	if !utf8.ValidString(s) || strings.TrimSpace(s) == "" || utf8.RuneCountInString(s) > max {
		return false
	}
	for _, r := range s {
		if r < 32 && r != '\n' && r != '\t' && r != '\r' || r >= 127 && r <= 159 {
			return false
		}
	}
	return true
}

func fileURI(file, query string) string {
	path := filepath.ToSlash(file)
	if runtime.GOOS == "windows" {
		path = "/" + path
	}
	uri := url.URL{Scheme: "file", Path: path, RawQuery: query}
	return uri.String()
}

// Use a private, dedicated directory, never a path supplied by a tool.
func Open(home, name string, create bool) (*Store, error) {
	if !projectName.MatchString(name) || !filepath.IsAbs(home) {
		return nil, ErrInvalid
	}
	home = filepath.Clean(home)
	if create {
		if err := os.MkdirAll(home, 0700); err != nil {
			return nil, err
		}
	}
	info, err := os.Lstat(home)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrUninitialized
	}
	if err != nil || !info.IsDir() || !private(info) {
		return nil, ErrUnsafe
	}
	file := filepath.Join(home, "project-"+name+".db")
	if create {
		f, err := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if err == nil {
			if err = f.Close(); err != nil {
				return nil, err
			}
		} else if !errors.Is(err, os.ErrExist) {
			return nil, err
		}
	}
	info, err = os.Lstat(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrUninitialized
	}
	if err != nil || !info.Mode().IsRegular() || !private(info) {
		return nil, ErrUnsafe
	}
	db, err := sql.Open("sqlite", fileURI(file, "mode=rw&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_txlock=immediate"))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &Store{db: db, Name: name, recordID: uuid.NewString}
	err = s.transaction(context.Background(), func(tx *sql.Tx) error {
		var version int
		if err := tx.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
			return err
		}
		switch version {
		case 0:
			if !create {
				return ErrUninitialized
			}
			var tables int
			if err := tx.QueryRow("SELECT count(*) FROM sqlite_schema").Scan(&tables); err != nil || tables != 0 {
				return ErrUnsafe
			}
			if _, err := tx.Exec(schema); err != nil {
				return err
			}
			if _, err := tx.Exec("INSERT INTO project VALUES(1,?,?)", name, uuid.NewString()); err != nil {
				return err
			}
		case 1, 2, 3, 4, 5, 6:
		default:
			return ErrUnsafe
		}
		if err := tx.QueryRow("SELECT id FROM project WHERE singleton=1 AND name=?", name).Scan(&s.ID); err != nil || !ValidID(s.ID) {
			return ErrUnsafe
		}
		if version < 2 {
			if _, err := tx.Exec(v2); err != nil {
				return err
			}
		}
		if version < 3 {
			if _, err := tx.Exec(v3); err != nil {
				return err
			}
		}
		if version < 4 {
			if _, err := tx.Exec(v4); err != nil {
				return err
			}
			if err := backfillTrace(tx); err != nil {
				return err
			}
		}
		return upgradeCurrent(tx, version)
	})
	if err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// Shared by named projects and verified writable workspaces.
func upgradeCurrent(tx *sql.Tx, version int) error {
	if version < 5 {
		if _, err := tx.Exec(v5); err != nil {
			return err
		}
	}
	if version < 6 {
		if _, err := tx.Exec(v6); err != nil {
			return err
		}
	}
	return nil
}

func private(i os.FileInfo) bool { return runtime.GOOS == "windows" || i.Mode().Perm()&0077 == 0 }

// BEGIN IMMEDIATE serializes the lookup and mutation across separate MCP processes.
func (s *Store) transaction(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func audit(tx *sql.Tx, action, outcome, id string) error {
	_, err := tx.Exec("INSERT INTO audit VALUES(?,?,nullif(?,''),?)", action, outcome, id, now())
	return err
}

func (s *Store) Deny(ctx context.Context, action string) error {
	switch action {
	case "extract", "retain", "delete_memory", "restore", "review":
	default:
		return ErrInvalid
	}
	if err := s.transaction(ctx, func(tx *sql.Tx) error { return audit(tx, action, "denied", "") }); err != nil {
		return err
	}
	return ErrConfirm
}
