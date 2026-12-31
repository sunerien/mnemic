package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"github.com/google/uuid"
	"github.com/sunerien/mnemic/internal/memory"
)

// A grant is bound to the enrollment, the personal file and a fresh grant
// epoch. Disable followed by enable must never revive a running old client.
type preferenceGrant struct {
	Store string `json:"store"`
	File  string `json:"file"`
	Epoch string `json:"epoch"`
}

func (g preferenceGrant) valid() bool {
	return memory.ValidID(g.Store) && memory.ValidID(g.Epoch) && g.File != ""
}

// Keep personal state outside registered workspaces and Git working trees,
// including when the operator has redirected the private configuration home.
func personalPath(home string) (string, error) {
	real, err := filepath.EvalSymlinks(home)
	if err != nil || !filepath.IsAbs(real) {
		return "", memory.ErrUnsafe
	}
	for d := real; ; d = filepath.Dir(d) {
		if filepath.Base(d) == folder {
			return "", memory.ErrUnsafe
		}
		for _, marker := range []string{".git", folder} {
			if _, err = os.Lstat(filepath.Join(d, marker)); !os.IsNotExist(err) {
				return "", memory.ErrUnsafe
			}
		}
		if d == filepath.Dir(d) {
			break
		}
	}
	return filepath.Join(real, "personal.db"), nil
}

// Caller holds the private home lock. The only file name is hard-coded.
// Verify both before and after reading, never follow a replacement path.
func withPersonal(ctx context.Context, home string, create, write bool, grant preferenceGrant, fn func(*memory.PersonalDB, string) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	file, err := personalPath(home)
	if err != nil {
		return err
	}
	key, err := inspect(file, false)
	fresh := errors.Is(err, os.ErrNotExist)
	if err != nil && (!fresh || !create) {
		return err
	}
	if grant.valid() && grant.File != key {
		return memory.ErrUnsafe
	}
	for _, suffix := range []string{"-journal", "-shm", "-wal"} {
		if _, e := inspect(file+suffix, false); !os.IsNotExist(e) && (fresh || e != nil) {
			return memory.ErrUnsafe
		}
	}
	if fresh {
		// Prepare the first committed preference out of sight. A failed or
		// cancelled initialization must not leave a blank database at this path.
		f, err := os.CreateTemp(filepath.Dir(file), ".personal-*")
		if err != nil {
			return err
		}
		defer os.Remove(f.Name())
		if err = f.Close(); err != nil {
			return err
		}
		key, err = inspect(f.Name(), false)
		if err != nil {
			return err
		}
		db, err := memory.OpenPersonal(ctx, f.Name(), true, true)
		if err != nil {
			return err
		}
		if err = errors.Join(fn(db, key), db.Close()); err != nil {
			return err
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		if check, err := inspect(f.Name(), false); err != nil || check != key {
			return memory.ErrUnsafe
		}
		return os.Link(f.Name(), file)
	}
	db, err := memory.OpenPersonal(ctx, file, false, write)
	if err != nil {
		return err
	}
	defer db.Close()
	if grant.valid() && grant.Store != db.ID {
		return memory.ErrUnsafe
	}
	if err = fn(db, key); err != nil {
		return err
	}
	if check, err := inspect(file, false); err != nil || check != key {
		return memory.ErrUnsafe
	}
	return nil
}

func SavePreference(ctx context.Context, home, key, value, expected string, confirm bool) (string, error) {
	if !confirm {
		return "", memory.ErrConfirm
	}
	clean, err := memory.PreferenceInput(key, value)
	if err != nil {
		return "", err
	}
	if expected != "" && !memory.ValidID(expected) {
		return "", memory.ErrInvalid
	}
	var id string
	err = withHomeLock(home, func() error {
		return withPersonal(ctx, home, expected == "", true, preferenceGrant{}, func(p *memory.PersonalDB, _ string) error {
			var e error
			id, e = p.Save(ctx, clean, expected, true)
			return e
		})
	})
	if err != nil {
		return "", err
	}
	return id, nil
}

func DeletePreference(ctx context.Context, home, id string, confirm bool) error {
	if !confirm {
		return memory.ErrConfirm
	}
	if !memory.ValidID(id) {
		return memory.ErrInvalid
	}
	return withHomeLock(home, func() error {
		return withPersonal(ctx, home, false, true, preferenceGrant{}, func(p *memory.PersonalDB, _ string) error {
			return p.Delete(ctx, id, true)
		})
	})
}

func PersonalList(ctx context.Context, home string) ([]memory.Preference, error) {
	var out []memory.Preference
	err := withHomeLock(home, func() error {
		return withPersonal(ctx, home, false, false, preferenceGrant{}, func(p *memory.PersonalDB, _ string) error {
			var e error
			out, e = p.List(ctx)
			return e
		})
	})
	if errors.Is(err, os.ErrNotExist) {
		return []memory.Preference{}, nil
	}
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (a Access) SetPreferences(ctx context.Context, enable, confirm bool) (Access, error) {
	if !confirm {
		return Access{}, memory.ErrConfirm
	}
	if a.root == "" || a.store == nil {
		return Access{}, memory.ErrInvalid
	}
	err := a.withSettings(true, func(live permissions) (permissions, error) {
		if live.Personal != a.grants.Personal {
			return live, memory.ErrConflict
		}
		// Revocation remains possible if the personal database is missing.
		var grant preferenceGrant
		if enable {
			err := withPersonal(ctx, a.home, false, false, preferenceGrant{}, func(p *memory.PersonalDB, key string) error {
				if _, err := p.List(ctx); err != nil {
					return err
				}
				grant = live.Personal
				if !grant.valid() || grant.Store != p.ID || grant.File != key {
					grant = preferenceGrant{p.ID, key, uuid.NewString()}
				}
				return nil
			})
			if err != nil {
				return live, err
			}
		}
		live.Personal = grant
		a.grants = live
		return live, nil
	})
	if err != nil {
		return Access{}, err
	}
	return a, nil
}
