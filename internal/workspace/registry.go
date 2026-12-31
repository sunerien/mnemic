// Package workspace keeps trust decisions outside the checkout. A UUID in
// repository-controlled data is never sufficient to grant access.
package workspace

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/sunerien/mnemic/internal/memory"
)

type Project struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Path   string `json:"path"`
	Backup string `json:"backup,omitempty"`
}

type binding struct {
	Project
	RootKey     string      `json:"root_key"`
	DirKey      string      `json:"dir_key"`
	DBKey       string      `json:"db_key"`
	Permissions permissions `json:"permissions,omitzero"`
}

func inspect(path string, dir bool) (string, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if st.IsDir() != dir || (!dir && !st.Mode().IsRegular()) || st.Mode().Perm()&0077 != 0 {
		return "", memory.ErrUnsafe
	}
	return identity(st)
}

func readFile(path string, limit int64) ([]byte, error) {
	if _, err := inspect(path, false); err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, memory.ErrUnsafe
	}
	return data, nil
}

const registryLimit = 4 << 20

func registry(home string) ([]binding, error) {
	if !filepath.IsAbs(home) {
		return nil, memory.ErrInvalid
	}
	if _, err := inspect(home, true); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	data, err := readFile(filepath.Join(home, "projects.json"), registryLimit)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	var rows []binding
	if err != nil || json.Unmarshal(data, &rows) != nil {
		return nil, memory.ErrUnsafe
	}
	ids, paths := map[string]bool{}, map[string]bool{}
	for _, r := range rows {
		if !memory.ValidID(r.ID) || !filepath.IsAbs(r.Path) || ids[r.ID] || paths[r.Path] {
			return nil, memory.ErrUnsafe
		}
		ids[r.ID], paths[r.Path] = true, true
	}
	return rows, nil
}

func Projects(home string) ([]Project, error) {
	rows, err := registry(home)
	out := make([]Project, 0, len(rows))
	for _, b := range rows {
		out = append(out, b.Project)
	}
	slices.SortFunc(out, func(a, b Project) int {
		if a.Name == b.Name {
			return strings.Compare(a.Path, b.Path)
		}
		return strings.Compare(a.Name, b.Name)
	})
	return out, err
}

// Serialize local enrollment and publish the registry with one rename.
// Readers see either snapshot and never need write access.
func update(home string, fn func([]binding) ([]binding, error)) error {
	return updateWhen(home, nil, fn)
}

type guard func([]binding) error

func updateWhen(home string, before guard, fn func([]binding) ([]binding, error)) error {
	return withHomeLock(home, func() error {
		rows, err := registry(home)
		if err != nil {
			return err
		}
		if before != nil {
			if err := before(rows); err != nil {
				return err
			}
		}
		rows, err = fn(rows)
		if err != nil {
			return err
		}
		return writeSettings(home, "projects.json", rows)
	})
}

func withHomeLock(home string, fn func() error) error {
	if !filepath.IsAbs(home) {
		return memory.ErrInvalid
	}
	if err := os.MkdirAll(home, 0700); err != nil {
		return err
	}
	if _, err := inspect(home, true); err != nil {
		return err
	}
	dir, err := os.Open(home)
	if err != nil {
		return err
	}
	defer dir.Close()
	if err = lock(dir); err != nil {
		return err
	}
	return fn()
}

func writeSettings(home, name string, v any) error {
	data, err := json.Marshal(v)
	if err != nil || len(data) > registryLimit {
		return memory.ErrInvalid
	}
	f, err := os.CreateTemp(home, ".projects-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(home, name))
}

func Forget(home, id string) error { return forget(home, id, nil) }

func forget(home, id string, before guard) error {
	if !memory.ValidID(id) {
		return memory.ErrInvalid
	}
	return updateWhen(home, before, func(rows []binding) ([]binding, error) {
		for i, r := range rows {
			if r.ID == id {
				return slices.Delete(rows, i, i+1), nil
			}
		}
		return nil, memory.ErrNotFound
	})
}
