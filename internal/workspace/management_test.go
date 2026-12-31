package workspace

import (
	"os"
	"path/filepath"
	"testing"
)

func oneGrant(t *testing.T, home, root, status string) Grant {
	t.Helper()
	grants, err := ApproveRoots(home, []string{root})
	check(t, err)
	if got := grants[0].Choice().Status; got != status {
		t.Fatalf("got %s, want %s", got, status)
	}
	return grants[0]
}

func TestManageExactRoots(t *testing.T) {
	home, root := fixture(t)
	alias := root + "-alias"
	check(t, os.Symlink(root, alias))
	for _, invalid := range [][]string{nil, {root, root}, {alias}, {root + "/.."}, {root + "-absent"}, {"."}, {home}} {
		if _, err := ApproveRoots(home, invalid); err == nil {
			t.Fatalf("approved %v", invalid)
		}
	}
	g := oneGrant(t, home, root, "empty")
	for _, name := range []string{"bad\nname", "fake\u202eid", " "} {
		if _, err := g.Apply(t.Context(), "create", name); err == nil {
			t.Fatal("invalid name")
		}
	}
	if _, err := g.Apply(t.Context(), "register", ""); err == nil {
		t.Fatal("empty root cannot be registered")
	}
	check(t, os.Rename(root, root+"-old"))
	check(t, os.Mkdir(root, 0700))
	if _, err := g.Apply(t.Context(), "create", ""); err == nil {
		t.Fatal("accepted replacement")
	}
	if _, err := os.Lstat(filepath.Join(root, folder)); !os.IsNotExist(err) {
		t.Fatal("wrote replacement")
	}
}

func TestManageMoveForgetRegister(t *testing.T) {
	home, root := fixture(t)
	ctx := t.Context()
	p, err := Init(ctx, home, root, "Atlas", "")
	check(t, err)
	old := oneGrant(t, home, root, "registered")
	moved := root + "2"
	check(t, os.Rename(root, moved))
	if _, err := old.OpenRead(); err == nil {
		t.Fatal("stale selection")
	}
	if _, err := old.Apply(ctx, "forget", ""); err == nil {
		t.Fatal("stale preview")
	}
	missing := oneGrant(t, home, root, "missing")
	g := oneGrant(t, home, moved, "moved")
	if g.Choice().PreviousPath != root || g.Choice().ID != p.ID {
		t.Fatal("move lost identity")
	}
	g, err = g.Apply(ctx, "locate", "")
	check(t, err)
	if _, err = missing.Apply(ctx, "forget", ""); err == nil {
		t.Fatal("stale missing path")
	}
	g, err = g.Apply(ctx, "forget", "")
	check(t, err)
	if g.Choice().Status != "unregistered" {
		t.Fatal(g.Choice())
	}
	if _, err = os.Stat(filepath.Join(moved, folder, "memory.db")); err != nil {
		t.Fatal("forgot the database")
	}
	if _, err = g.OpenRead(); err == nil {
		t.Fatal("read unregistered data")
	}
	g, err = g.Apply(ctx, "register", "")
	check(t, err)
	db, err := g.OpenRead()
	check(t, err)
	if db.ID != p.ID {
		t.Fatal("replaced database")
	}
	check(t, db.Close())
	check(t, os.Rename(moved, root))
	_, err = oneGrant(t, home, moved, "missing").Apply(ctx, "forget", "")
	check(t, err)
	list, err := Projects(home)
	check(t, err)
	if len(list) != 0 {
		t.Fatal(list)
	}
}

func TestManageRejectsCopiesAndDBSubstitution(t *testing.T) {
	home, root := fixture(t)
	ctx := t.Context()
	p, err := Init(ctx, home, root, "Atlas", "")
	check(t, err)
	other := root + "2"
	check(t, os.MkdirAll(filepath.Join(other, folder), 0700))
	for _, f := range []string{".gitignore", "memory.db", "config.json"} {
		b, err := os.ReadFile(filepath.Join(root, folder, f))
		check(t, err)
		check(t, os.WriteFile(filepath.Join(other, folder, f), b, 0600))
	}
	copy := oneGrant(t, home, other, "conflict")
	if _, err := copy.Apply(ctx, "locate", ""); err == nil {
		t.Fatal("accepted copy")
	}
	check(t, os.Rename(root, root+"-gone"))
	oneGrant(t, home, other, "conflict")
	check(t, os.Rename(root+"-gone", root))
	check(t, Forget(home, p.ID))
	entries, err := ApproveRoots(home, []string{root, other})
	check(t, err)
	for _, g := range entries {
		if g.Choice().Status != "conflict" {
			t.Fatal("ambiguous UUID")
		}
	}
	g := oneGrant(t, home, other, "unregistered")
	db := filepath.Join(other, folder, "memory.db")
	b, err := os.ReadFile(db)
	check(t, err)
	check(t, os.Rename(db, db+".old"))
	check(t, os.WriteFile(db, b, 0600))
	if _, err := g.Apply(ctx, "register", ""); err == nil {
		t.Fatal("registered substituted DB")
	}
	list, err := Projects(home)
	check(t, err)
	if len(list) != 0 {
		t.Fatal(list)
	}
}
