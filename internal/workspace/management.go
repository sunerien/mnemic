package workspace

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/sunerien/mnemic/internal/memory"
)

// Choice contains only fields intended for a local confirmation screen.
type Choice struct {
	Project
	Status       string `json:"status"`
	PreviousPath string `json:"previous_path,omitempty"`
}

// Grant pins one exact root. The browser can select an existing grant but
// cannot supply a path or create a grant from a UUID.
type Grant struct {
	home                string
	choice              Choice
	current, registered binding
}

func (g Grant) Choice() Choice { return g.choice }

func displayable(s string) bool {
	return utf8.ValidString(s) && strings.IndexFunc(s, func(r rune) bool {
		return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || r == '\u2028' || r == '\u2029'
	}) < 0
}

func ApproveRoots(home string, roots []string) ([]Grant, error) {
	if len(roots) == 0 || len(roots) > 32 {
		return nil, memory.ErrInvalid
	}
	rows, err := registry(home)
	if err != nil {
		return nil, err
	}
	grants := make([]Grant, 0, len(roots))
	seen := map[string]bool{}
	for _, root := range roots {
		if !filepath.IsAbs(root) || filepath.Clean(root) != root || filepath.Dir(root) == root || !displayable(root) || seen[root] || root == home || strings.HasPrefix(root, home+string(os.PathSeparator)) || strings.Contains(root+string(os.PathSeparator), string(os.PathSeparator)+folder+string(os.PathSeparator)) {
			return nil, memory.ErrInvalid
		}
		seen[root] = true
		g, err := inspectGrant(home, root, rows)
		if err != nil {
			return nil, err
		}
		grants = append(grants, g)
	}
	// Two unregistered copies offer no independently trusted original.
	for i, g := range grants {
		if g.choice.Status == "unregistered" {
			for j, other := range grants {
				if j != i && other.choice.ID == g.choice.ID {
					grants[i].choice.Status = "conflict"
					break
				}
			}
		}
	}
	return grants, nil
}

func inspectGrant(home, root string, rows []binding) (Grant, error) {
	g := Grant{home: home, choice: Choice{Project: Project{Path: root, Name: filepath.Base(root)}, Status: "conflict"}}
	for _, r := range rows {
		if r.Path == root {
			g.registered = r
			break
		}
	}
	if _, err := os.Lstat(root); os.IsNotExist(err) && g.registered.ID != "" {
		if !displayable(g.registered.Name) {
			return Grant{}, memory.ErrUnsafe
		}
		g.choice.Project = g.registered.Project
		g.choice.Status = "missing"
		return g, nil
	}
	key, err := rootKey(root)
	if err != nil {
		return Grant{}, err
	}
	g.current.RootKey = key
	if _, err := os.Lstat(filepath.Join(root, folder)); os.IsNotExist(err) {
		if g.registered.ID == "" {
			g.choice.Status = "empty"
		}
		return g, nil
	}
	b, err := inspectProject(root)
	if err != nil || !displayable(b.Name) {
		return g, nil
	}
	g.current = b
	g.choice.Project = b.Project
	switch {
	case g.registered.ID != "":
		expected := g.registered
		expected.Permissions = permissions{}
		if b != expected {
			return g, nil
		}
		g.choice.Status = "registered"
	default:
		g.choice.Status = "unregistered"
		for _, r := range rows {
			if r.ID != b.ID {
				continue
			}
			g.registered = r
			if _, err := os.Lstat(r.Path); !os.IsNotExist(err) || b.RootKey != r.RootKey || b.DirKey != r.DirKey || b.DBKey != r.DBKey || !displayable(r.Path) {
				g.choice.Status = "conflict"
				return g, nil
			}
			g.choice.Status = "moved"
			g.choice.PreviousPath = r.Path
		}
	}
	// A local config cannot vouch for the database's UUID.
	db, err := b.open(true)
	if err != nil || db.Close() != nil {
		g.choice.Status = "conflict"
	}
	return g, nil
}

func (g Grant) verify(rows []binding) error {
	next, err := inspectGrant(g.home, g.choice.Path, rows)
	if err != nil || next != g || g.choice.Status == "conflict" {
		return memory.ErrConflict
	}
	return nil
}

func (g Grant) OpenRead() (*memory.Store, error) {
	if g.choice.Status != "registered" {
		return nil, ErrTrust
	}
	rows, err := registry(g.home)
	if err != nil {
		return nil, err
	}
	if err = g.verify(rows); err != nil {
		return nil, err
	}
	return g.current.open(true)
}

// WithStore serializes a short confirmed local write with enrollment changes.
// Never wait for user input or call external models while holding this lock.
func (g Grant) WithStore(ctx context.Context, fn func(*memory.Store) error) error {
	if g.choice.Status != "registered" {
		return ErrTrust
	}
	return withHomeLock(g.home, func() error {
		rows, err := registry(g.home)
		if err != nil {
			return err
		}
		if err = g.verify(rows); err != nil {
			return err
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		db, err := g.current.open(false)
		if err != nil {
			return err
		}
		defer db.Close()
		return fn(db)
	})
}

func (g Grant) Preview(action, name string) (Choice, error) {
	c := g.choice
	if action != "create" && name != "" {
		return Choice{}, memory.ErrInvalid
	}
	switch {
	case action == "create" && c.Status == "empty":
		if name != "" {
			c.Name = name
		}
		if !validName(c.Name) || !displayable(c.Name) {
			return Choice{}, memory.ErrInvalid
		}
	case action == "register" && c.Status == "unregistered":
	case action == "locate" && c.Status == "moved":
	case action == "forget" && (c.Status == "registered" || c.Status == "missing"):
	default:
		return Choice{}, memory.ErrConflict
	}
	rows, err := registry(g.home)
	if err != nil {
		return Choice{}, err
	}
	return c, g.verify(rows)
}

// The final verification runs inside the same registry lock as the change.
// No other enrollment operation can change the selection between the two.
func (g Grant) Apply(ctx context.Context, action, name string) (Grant, error) {
	c, err := g.Preview(action, name)
	if err != nil {
		return Grant{}, err
	}
	before := func(rows []binding) error {
		if err := g.verify(rows); err != nil {
			return err
		}
		return ctx.Err()
	}
	var p Project
	switch action {
	case "create":
		p, err = initialize(ctx, g.home, c.Path, name, "", before)
	case "register", "locate":
		p, err = register(g.home, c.Path, c.ID, before)
	case "forget":
		err = forget(g.home, c.ID, before)
	}
	if err != nil {
		return Grant{}, err
	}
	if c.Status == "missing" {
		return Grant{}, nil
	}
	rows, err := registry(g.home)
	if err != nil {
		return Grant{}, err
	}
	next, err := inspectGrant(g.home, c.Path, rows)
	if err != nil || next.current.RootKey != g.current.RootKey {
		return Grant{}, memory.ErrConflict
	}
	if action == "forget" {
		if next.choice.Status != "unregistered" || next.current != g.current {
			return Grant{}, memory.ErrConflict
		}
	} else if next.choice.Status != "registered" || next.choice.Project != p || action != "create" && next.current != g.current {
		return Grant{}, memory.ErrConflict
	}
	return next, nil
}
