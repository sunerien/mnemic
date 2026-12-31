package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/sunerien/mnemic/internal/memory"
)

var (
	ErrLegacy  = errors.New("legacy workspace found; preview with migrate --workspace")
	ErrTracked = errors.New("Git already tracks .mnemic files; remove them from the index and review exposed data")
	ErrTrust   = errors.New("workspace not registered; verify its origin before using register --workspace --id UUID --confirm")
)

const folder = ".mnemic"

type config struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

// Nearest Git marker wins, even for a worktree. Never follow gitdir contents
// during discovery. Outside Git, reuse the closest initialized parent.
func Root() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	cwd, err = filepath.EvalSymlinks(cwd)
	if err != nil {
		return "", err
	}
	nearest := ""
	for dir := cwd; ; dir = filepath.Dir(dir) {
		st, err := os.Lstat(filepath.Join(dir, ".git"))
		if err == nil {
			if !st.IsDir() && !st.Mode().IsRegular() {
				return "", memory.ErrUnsafe
			}
			return dir, nil
		}
		if !os.IsNotExist(err) {
			return "", memory.ErrUnsafe
		}
		if nearest == "" {
			if _, err = os.Lstat(filepath.Join(dir, folder)); err == nil {
				nearest = dir
			} else if !os.IsNotExist(err) {
				return "", memory.ErrUnsafe
			}
		}
		if filepath.Dir(dir) == dir {
			break
		}
	}
	if nearest != "" {
		return nearest, nil
	}
	return cwd, nil
}

func LegacyName(root string) string {
	digest := sha256.Sum256([]byte(root))
	return "ws-" + hex.EncodeToString(digest[:16])
}

func Preview(home, root string) (Project, error) {
	if _, err := inspect(home, true); err != nil {
		return Project{}, err
	}
	name := LegacyName(root)
	file := filepath.Join(home, "project-"+name+".db")
	if _, err := inspect(file, false); err != nil {
		return Project{}, err
	}
	id, _, err := memory.SnapshotLegacy(context.Background(), home, name, "")
	return Project{ID: id, Name: name, Path: root}, err
}

func rootKey(root string) (string, error) {
	canonical, err := filepath.EvalSymlinks(root)
	if err != nil || canonical != root || !filepath.IsAbs(root) {
		return "", memory.ErrUnsafe
	}
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0022 != 0 {
		return "", memory.ErrUnsafe
	}
	return identity(info)
}

func validName(s string) bool {
	return len(s) <= 256 && utf8.ValidString(s) && strings.TrimSpace(s) != "" && strings.IndexFunc(s, unicode.IsControl) < 0
}

func inspectProject(root string) (binding, error) {
	var b binding
	b.Path = root
	var err error
	if b.RootKey, err = rootKey(root); err != nil {
		return b, err
	}
	dir := filepath.Join(root, folder)
	if b.DirKey, err = inspect(dir, true); err != nil {
		return b, err
	}
	ignore, err := readFile(filepath.Join(dir, ".gitignore"), 64)
	if err != nil || string(ignore) != "*\n" {
		return b, memory.ErrUnsafe
	}
	raw, err := readFile(filepath.Join(dir, "config.json"), 4096)
	var c config
	if err != nil || json.Unmarshal(raw, &c) != nil || !memory.ValidID(c.ID) {
		return b, memory.ErrUnsafe
	}
	b.ID, b.Name = c.ID, c.Name
	if b.Name == "" {
		b.Name = filepath.Base(root)
	}
	if !validName(b.Name) {
		return b, memory.ErrInvalid
	}
	db := filepath.Join(dir, "memory.db")
	if b.DBKey, err = inspect(db, false); err != nil {
		return b, err
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if _, err := inspect(db+suffix, false); err != nil && !os.IsNotExist(err) {
			return b, err
		}
	}
	return b, nil
}

func (b binding) open(readOnly bool) (*memory.Store, error) {
	b.Permissions = permissions{} // settings belong to local enrollment, never the checkout
	current, err := inspectProject(b.Path)
	if err != nil || current != b {
		return nil, memory.ErrUnsafe
	}
	s, err := memory.OpenWorkspaceFile(filepath.Join(b.Path, folder, "memory.db"), b.ID, readOnly)
	if err != nil {
		return nil, err
	}
	if again, err := inspectProject(b.Path); err != nil || again != b {
		s.Close()
		return nil, memory.ErrUnsafe
	}
	return s, nil
}

func Open(home, root string, readOnly bool) (*memory.Store, error) {
	rows, err := registry(home)
	if err != nil {
		return nil, err
	}
	for _, b := range rows {
		if b.Path == root {
			return b.open(readOnly)
		}
	}
	if _, err = os.Lstat(filepath.Join(root, folder)); !os.IsNotExist(err) {
		return nil, ErrTrust
	}
	if _, err = os.Lstat(filepath.Join(home, "project-"+LegacyName(root)+".db")); !os.IsNotExist(err) {
		return nil, ErrLegacy
	}
	return nil, memory.ErrUninitialized
}

func OpenID(home, id string) (*memory.Store, error) {
	rows, err := registry(home)
	if err != nil {
		return nil, err
	}
	for _, b := range rows {
		if b.ID == id {
			return b.open(true)
		}
	}
	return nil, memory.ErrNotFound
}

// Only explicit local enrollment may invoke Git, never the MCP host or hook.
func checkGit(root string) error {
	if _, err := os.Lstat(filepath.Join(root, ".git")); os.IsNotExist(err) {
		return nil
	}
	cmd := exec.Command("git", "-C", root, "-c", "core.fsmonitor=false", "ls-files", "--cached", "--", folder)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "GIT_OPTIONAL_LOCKS=0"}
	out, err := cmd.Output()
	if err != nil {
		return memory.ErrUnsafe
	}
	if len(out) > 0 {
		return ErrTracked
	}
	return nil
}

func Register(home, root, id string) (Project, error) { return register(home, root, id, nil) }

func register(home, root, id string, before guard) (Project, error) {
	var p Project
	if !memory.ValidID(id) {
		return p, memory.ErrInvalid
	}
	err := updateWhen(home, before, func(rows []binding) ([]binding, error) {
		if _, err := rootKey(root); err != nil {
			return nil, err
		}
		if err := checkGit(root); err != nil {
			return nil, err
		}
		b, err := inspectProject(root)
		if err != nil {
			return nil, err
		}
		if b.ID != id {
			return nil, memory.ErrConflict
		}
		// Check both uniqueness constraints against the entire registry before
		// replacing a stale binding. Its destination may belong to another ID.
		previous := -1
		for i, r := range rows {
			if r.Path == root && r.ID != id {
				return nil, memory.ErrConflict
			}
			if r.ID == id {
				if r.Path != root {
					if _, err := os.Lstat(filepath.Join(r.Path, folder)); !os.IsNotExist(err) {
						return nil, memory.ErrConflict
					}
				}
				previous = i
			}
		}
		db, err := b.open(true)
		if err != nil {
			return nil, err
		}
		if err = db.Close(); err != nil {
			return nil, err
		}
		p = b.Project
		if previous >= 0 {
			rows[previous] = b
			return rows, nil
		}
		return append(rows, b), nil
	})
	return p, err
}
