package workspace

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"

	"github.com/google/uuid"
	"github.com/sunerien/mnemic/internal/memory"
)

// Permissions live in the operator's private home. Registration changes drop
// grants. A copied database, config.json or imported snapshot cannot opt in.
type permissions struct {
	Personal preferenceGrant `json:"personal,omitzero"`
	Capture  string          `json:"capture,omitempty"`
	Epoch    string          `json:"epoch,omitempty"`
}

type Access struct {
	store                       *memory.Store
	home, root, id, name, dbKey string
	grants                      permissions
}

type namedSettings struct {
	ID     string      `json:"id"`
	DBKey  string      `json:"db_key"`
	Grants permissions `json:"permissions"`
}

func LocalAccess(home, root string, s *memory.Store) (Access, error) {
	// Preserve named, confirmed-only service on platforms without local locks.
	if root == "" && runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		return Access{}, nil
	}
	a := Access{store: s, home: home, root: root, id: s.ID, name: s.Name}
	if !memory.ValidID(a.id) || filepath.Base(a.name) != a.name {
		return Access{}, memory.ErrInvalid
	}
	err := a.withSettings(false, func(p permissions) (permissions, error) {
		a.grants = p
		return p, nil
	})
	return a, err
}

// ForStore fails closed if a library caller reuses another server's options.
func (a Access) ForStore(s *memory.Store) Access {
	if a.store != nil && a.store != s {
		return Access{grants: permissions{Capture: "manual"}}
	}
	return a
}

func (a Access) Mode() string {
	if a.grants.Capture == "" {
		return "confirm"
	}
	return a.grants.Capture
}

func validMode(mode string) bool { return mode == "manual" || mode == "confirm" || mode == "drafts" }

func (a Access) SetCapture(mode string, confirm bool) (Access, error) {
	if !confirm {
		return Access{}, memory.ErrConfirm
	}
	if a.home == "" || !validMode(mode) {
		return Access{}, memory.ErrInvalid
	}
	err := a.withSettings(true, func(live permissions) (permissions, error) {
		if live != a.grants {
			return permissions{}, memory.ErrConflict
		}
		if a.Mode() != mode {
			a.grants.Capture = mode
			a.grants.Epoch = uuid.NewString()
		}
		return a.grants, nil
	})
	if err != nil {
		return Access{}, err
	}
	return a, nil
}

// Keep the private directory lock until the short SQLite transaction commits.
// A revocation and a submission therefore have one order across processes.
// Callers must never do model I/O while holding this lock.
func (a Access) UseCapture(fn func(draftEpoch string) error) error {
	if a.Mode() == "manual" {
		return memory.ErrConflict
	}
	// The library default only allows explicitly confirmed submissions.
	if a.home == "" {
		return fn("")
	}
	return a.withSettings(false, func(live permissions) (permissions, error) {
		if live.Capture != a.grants.Capture || live.Epoch != a.grants.Epoch {
			return permissions{}, memory.ErrConflict
		}
		if live.Capture == "drafts" {
			return live, fn(live.Epoch)
		}
		return live, fn("")
	})
}

func (a *Access) withSettings(write bool, fn func(permissions) (permissions, error)) error {
	return withHomeLock(a.home, func() error {
		check := func(p permissions) (permissions, error) {
			if (p.Capture != "" || p.Epoch != "") && (!validMode(p.Capture) || !memory.ValidID(p.Epoch)) {
				return permissions{}, memory.ErrUnsafe
			}
			return fn(p)
		}
		if a.root == "" {
			return a.named(write, check)
		}
		home, err := filepath.EvalSymlinks(a.home)
		if err != nil {
			return err
		}
		if rel, err := filepath.Rel(a.root, home); err != nil || filepath.IsLocal(rel) {
			return memory.ErrUnsafe
		}
		rows, err := registry(a.home)
		if err != nil {
			return err
		}
		for i, b := range rows {
			if b.ID != a.id || b.Path != a.root {
				continue
			}
			live, err := inspectProject(a.root)
			stored := b.Permissions
			b.Permissions = permissions{}
			if err != nil || live != b || a.dbKey != "" && a.dbKey != b.DBKey {
				return memory.ErrUnsafe
			}
			a.dbKey = b.DBKey
			next, err := check(stored)
			if err != nil || !write {
				return err
			}
			rows[i].Permissions = next
			return writeSettings(a.home, "projects.json", rows)
		}
		return ErrTrust
	})
}

func (a *Access) named(write bool, fn func(permissions) (permissions, error)) error {
	key, err := inspect(filepath.Join(a.home, "project-"+a.name+".db"), false)
	if err != nil || a.dbKey != "" && a.dbKey != key {
		return memory.ErrUnsafe
	}
	a.dbKey = key
	name := "settings-" + a.name + ".json"
	raw, err := readFile(filepath.Join(a.home, name), 4096)
	var current namedSettings
	if err == nil {
		if json.Unmarshal(raw, &current) != nil || !memory.ValidID(current.ID) || current.DBKey == "" {
			return memory.ErrUnsafe
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var p permissions
	if current.DBKey == key && current.ID == a.id {
		p = current.Grants
	}
	next, err := fn(p)
	if err != nil || !write {
		return err
	}
	return writeSettings(a.home, name, namedSettings{a.id, key, next})
}
