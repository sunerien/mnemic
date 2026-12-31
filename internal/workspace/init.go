package workspace

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"

	"github.com/google/uuid"
	"github.com/sunerien/mnemic/internal/memory"
)

// Stage on the same volume, ignored by Git before any data arrives. A crash
// after the rename but before registry publication needs explicit registration.
func Init(ctx context.Context, home, root, name, legacyID string) (Project, error) {
	return initialize(ctx, home, root, name, legacyID, nil)
}

func initialize(ctx context.Context, home, root, name, legacyID string, before guard) (Project, error) {
	var p Project
	if name != "" && !validName(name) || legacyID != "" && !memory.ValidID(legacyID) {
		return p, memory.ErrInvalid
	}
	err := updateWhen(home, before, func(rows []binding) ([]binding, error) {
		if _, err := rootKey(root); err != nil {
			return nil, err
		}
		dest := filepath.Join(root, folder)
		if _, err := os.Lstat(dest); !os.IsNotExist(err) {
			return nil, memory.ErrConflict
		}
		for _, r := range rows {
			if r.Path == root || r.ID == legacyID {
				return nil, memory.ErrConflict
			}
		}
		if err := checkGit(root); err != nil {
			return nil, err
		}
		legacy := LegacyName(root)
		if legacyID == "" {
			if _, err := os.Lstat(filepath.Join(home, "project-"+legacy+".db")); !os.IsNotExist(err) {
				return nil, ErrLegacy
			}
		}
		stage, err := os.MkdirTemp(root, ".mnemic-init-")
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(stage)
		if err = os.WriteFile(filepath.Join(stage, ".gitignore"), []byte("*\n"), 0600); err != nil {
			return nil, err
		}
		var id, backup string
		target := filepath.Join(stage, "memory.db")
		if legacyID != "" {
			if _, err := Preview(home, root); err != nil {
				return nil, err
			}
			id, backup, err = memory.SnapshotLegacy(ctx, home, legacy, legacyID)
			if err != nil {
				return nil, err
			}
			if err = copySnapshot(filepath.Join(backup, "project-"+legacy+".db"), target); err != nil {
				return nil, err
			}
		} else {
			key := "ws-" + uuid.NewString()
			db, err := memory.Open(stage, key, true)
			if err != nil {
				return nil, err
			}
			id = db.ID
			if err = db.Close(); err != nil {
				return nil, err
			}
			if err = os.Rename(filepath.Join(stage, "project-"+key+".db"), target); err != nil {
				return nil, err
			}
		}
		data, err := json.Marshal(config{ID: id, Name: name})
		if err != nil {
			return nil, err
		}
		if err = os.WriteFile(filepath.Join(stage, "config.json"), data, 0600); err != nil {
			return nil, err
		}
		if err = ctx.Err(); err != nil {
			return nil, err
		}
		if err = os.Rename(stage, dest); err != nil {
			return nil, err
		}
		b, err := inspectProject(root)
		if err != nil || b.ID != id {
			return nil, memory.ErrUnsafe
		}
		db, err := b.open(true)
		if err != nil {
			return nil, err
		}
		if err = db.Close(); err != nil {
			return nil, err
		}
		p = b.Project
		p.Backup = backup
		return append(rows, b), nil
	})
	return p, err
}

func copySnapshot(source, target string) error {
	src, err := os.Open(source)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if _, err = io.Copy(dst, src); err == nil {
		err = dst.Sync()
	}
	if closeErr := dst.Close(); err == nil {
		err = closeErr
	}
	return err
}
