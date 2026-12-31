package workspace

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func fixture(t *testing.T) (string, string) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	check(t, err)
	root := filepath.Join(base, "demo")
	check(t, os.Mkdir(root, 0700))
	return filepath.Join(base, "private"), root
}

func TestRegistration(t *testing.T) {
	home, root := fixture(t)
	ctx := t.Context()
	if _, err := Open(home, root, false); !errors.Is(err, memory.ErrUninitialized) {
		t.Fatal(err)
	}
	p, err := Init(ctx, home, root, "", "")
	check(t, err)
	if p.Name != "demo" || !memory.ValidID(p.ID) {
		t.Fatal(p)
	}
	s, err := Open(home, root, false)
	check(t, err)
	defer s.Close()
	_, err = s.Retain(ctx, "SQLite", "db", true)
	check(t, err)
	moved := root + "2"
	check(t, s.Close())
	check(t, os.Rename(root, moved))
	check(t, os.Mkdir(root, 0700))
	if _, err = Open(home, root, false); err == nil {
		t.Fatal("reused path")
	}
	if _, err = Open(home, moved, false); err == nil {
		t.Fatal("move automatically trusted")
	}
	q, err := Register(home, moved, p.ID)
	check(t, err)
	if q.Name != "demo2" || q.ID != p.ID {
		t.Fatal(q)
	}
	s, err = OpenID(home, p.ID)
	check(t, err)
	if _, err = s.Retain(ctx, "forbidden", "x", true); err == nil {
		t.Fatal("viewer wrote data")
	}
	hits, err := s.Recall(ctx, "SQLite")
	check(t, err)
	if len(hits.Memories) != 1 {
		t.Fatal("memory lost")
	}
	check(t, s.Close())
	check(t, Forget(home, p.ID))
	if _, err = OpenID(home, p.ID); err == nil {
		t.Fatal("forgotten project visible")
	}
	_, err = os.Stat(filepath.Join(moved, ".mnemic", "memory.db"))
	check(t, err)
}

func TestUntrustedCopyAndReplacement(t *testing.T) {
	home, root := fixture(t)
	p, err := Init(t.Context(), home, root, "Alias", "")
	check(t, err)
	if p.Name != "Alias" {
		t.Fatal(p)
	}
	copyRoot := root + "-copy"
	check(t, os.CopyFS(copyRoot, os.DirFS(root)))
	dir := filepath.Join(copyRoot, ".mnemic")
	check(t, os.Chmod(dir, 0700))
	for _, name := range []string{"config.json", "memory.db", ".gitignore"} {
		check(t, os.Chmod(filepath.Join(dir, name), 0600))
	}
	if _, err = Open(home, copyRoot, true); err == nil {
		t.Fatal("trusted copy")
	}
	if _, err = Register(home, copyRoot, p.ID); !errors.Is(err, memory.ErrConflict) {
		t.Fatalf("duplicate: %v", err)
	}
	check(t, os.Rename(root, root+"-real"))
	check(t, os.Rename(copyRoot, root))
	if _, err = OpenID(home, p.ID); err == nil {
		t.Fatal("trusted replacement")
	}
}

func TestUnsafeFiles(t *testing.T) {
	for _, file := range []string{"config.json", "memory.db", "memory.db-journal", ".gitignore", "."} {
		t.Run(file, func(t *testing.T) {
			home, root := fixture(t)
			p, err := Init(t.Context(), home, root, "", "")
			check(t, err)
			target := filepath.Join(root, ".mnemic", file)
			if file != "memory.db-journal" {
				check(t, os.Rename(target, target+"-unsafe"))
			}
			check(t, os.Symlink(target+"-unsafe", target))
			if _, err = OpenID(home, p.ID); err == nil {
				t.Fatal("symlink accepted")
			}
		})
	}
}

func TestGitPrivacy(t *testing.T) {
	home, root := fixture(t)
	git := func(args ...string) string {
		t.Helper()
		c := exec.Command("git", args...)
		c.Dir = root
		out, err := c.CombinedOutput()
		check(t, err)
		return string(out)
	}
	git("init", "-q")
	p, err := Init(t.Context(), home, root, "", "")
	check(t, err)
	if got := git("status", "--porcelain", "--untracked-files=all"); got != "" {
		t.Fatal(got)
	}
	git("add", "-f", ".mnemic/config.json")
	check(t, Forget(home, p.ID))
	if _, err = Register(home, root, p.ID); !errors.Is(err, ErrTracked) {
		t.Fatal(err)
	}
}

func TestMigration(t *testing.T) {
	home, root := fixture(t)
	ctx := context.Background()
	name := LegacyName(root)
	s, err := memory.Open(home, name, true)
	check(t, err)
	id := s.ID
	r, err := s.Retain(ctx, "SQLite", "storage", true)
	check(t, err)
	check(t, s.SetProfile(ctx, r.Decisions[0].BeliefID, true, true))
	_, err = s.Consolidate(ctx, true)
	check(t, err)
	old, err := s.Retain(ctx, "retired", "old", true)
	check(t, err)
	_, err = s.SetDeleted(ctx, old.Decisions[0].BeliefID, true, true)
	check(t, err)
	_, err = s.Retain(ctx, "Redis", "storage", true)
	check(t, err)
	events, err := s.Audit(ctx, memory.Filter{Limit: 20})
	check(t, err)
	check(t, s.Close())
	originalPath := filepath.Join(home, "project-"+name+".db")
	before, err := os.ReadFile(originalPath)
	check(t, err)
	if _, err = Init(ctx, home, root, "", ""); !errors.Is(err, ErrLegacy) {
		t.Fatal(err)
	}
	preview, err := Preview(home, root)
	check(t, err)
	if preview.ID != id {
		t.Fatal(preview)
	}
	if _, err = os.Stat(filepath.Join(root, ".mnemic")); !os.IsNotExist(err) {
		t.Fatal("preview wrote data")
	}
	if _, err = Init(ctx, home, root, "", strings.Repeat("x", 36)); err == nil {
		t.Fatal("wrong ID")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = Init(cancelled, home, root, "", id); err == nil {
		t.Fatal("cancelled migration")
	}
	if _, err = os.Stat(filepath.Join(root, ".mnemic")); !os.IsNotExist(err) {
		t.Fatal("published after interruption")
	}
	p, err := Init(ctx, home, root, "", id)
	check(t, err)
	if p.ID != id || p.Backup == "" {
		t.Fatal(p)
	}
	if _, err = Init(ctx, home, root, "", id); err == nil {
		t.Fatal("overwrote local store")
	}
	after, err := os.ReadFile(originalPath)
	check(t, err)
	if !bytes.Equal(before, after) {
		t.Fatal("source file changed")
	}
	migrated, err := Open(home, root, false)
	check(t, err)
	original, err := memory.Open(home, name, false)
	check(t, err)
	backup, err := memory.Open(p.Backup, name, false)
	check(t, err)
	for _, db := range []*memory.Store{migrated, original, backup} {
		if db.ID != id {
			t.Fatal("project changed")
		}
		history, err := db.History(ctx, r.Decisions[0].BeliefID)
		check(t, err)
		pending, err := db.Pending(ctx, memory.Filter{Limit: 20})
		check(t, err)
		audit, err := db.Audit(ctx, memory.Filter{Limit: 20})
		check(t, err)
		if !reflect.DeepEqual(events, audit) {
			t.Fatal("audit changed")
		}
		profile, err := db.Profile(ctx, 0)
		check(t, err)
		deleted, err := db.List(ctx, memory.Filter{Limit: 20, Deleted: true})
		check(t, err)
		hits, err := db.Recall(ctx, "SQLite")
		check(t, err)
		if len(profile.Items) != 1 || len(deleted) != 1 || len(hits.Memories) != 1 {
			t.Fatal("lost profile, deletion or search")
		}
		if len(history) != 1 || len(pending) != 1 {
			t.Fatal("lost history or pending")
		}
		check(t, db.Close())
	}
}

func TestRegistrySafety(t *testing.T) {
	home, root := fixture(t)
	p, err := Init(t.Context(), home, root, "", "")
	check(t, err)
	file := filepath.Join(root, folder, "config.json")
	check(t, os.Chmod(file, 0644))
	if _, err = Open(home, root, true); err == nil {
		t.Fatal("public config accepted")
	}
	check(t, os.Chmod(file, 0600))
	other := "00000000-0000-0000-0000-000000000001"
	check(t, os.WriteFile(file, []byte(`{"id":"`+other+`"}`), 0600))
	if _, err = OpenID(home, p.ID); err == nil {
		t.Fatal("trusted modified config")
	}
	check(t, Forget(home, p.ID))
	if _, err = Register(home, root, other); err == nil {
		t.Fatal("trusted mismatched database")
	}
}

func TestParallelEnrollment(t *testing.T) {
	home, root := fixture(t)
	errs := make(chan error, 6)
	for i := range cap(errs) {
		path := root + string(rune('a'+i))
		check(t, os.Mkdir(path, 0700))
		go func() { _, err := Init(t.Context(), home, path, "", ""); errs <- err }()
	}
	for range cap(errs) {
		check(t, <-errs)
	}
	rows, err := Projects(home)
	check(t, err)
	if len(rows) != cap(errs) {
		t.Fatal("lost registration")
	}
}

func TestInterruptedRegistration(t *testing.T) {
	home, root := fixture(t)
	p, err := Init(t.Context(), home, root, "", "")
	check(t, err)
	// Crash window after the folder rename and before updating projects.json.
	check(t, os.Remove(filepath.Join(home, "projects.json")))
	if _, err = Open(home, root, false); !errors.Is(err, ErrTrust) {
		t.Fatal(err)
	}
	if _, err = Init(t.Context(), home, root, "", ""); !errors.Is(err, memory.ErrConflict) {
		t.Fatal(err)
	}
	_, err = Register(home, root, p.ID)
	check(t, err)
	s, err := Open(home, root, false)
	check(t, err)
	check(t, s.Close())
}

func TestMoveCannotOverwriteStaleRegistration(t *testing.T) {
	home, root := fixture(t)
	first, err := Init(t.Context(), home, root, "", "")
	check(t, err)
	dest := root + "-other"
	check(t, os.Mkdir(dest, 0700))
	second, err := Init(t.Context(), home, dest, "", "")
	check(t, err)
	check(t, os.Rename(dest, dest+"-moved"))
	check(t, os.Rename(root, dest))
	if _, err = Register(home, dest, first.ID); !errors.Is(err, memory.ErrConflict) {
		t.Fatalf("occupied registration: %v", err)
	}
	entries, err := Projects(home)
	check(t, err)
	if len(entries) != 2 {
		t.Fatal("registry corrupted")
	}
	check(t, Forget(home, second.ID))
	_, err = Register(home, dest, first.ID)
	check(t, err)
}

func TestTrackedCloneWarnsBeforeDatabaseAccess(t *testing.T) {
	home, root := fixture(t)
	check(t, exec.Command("git", "init", "-q", root).Run())
	check(t, os.Mkdir(filepath.Join(root, folder), 0755))
	check(t, os.WriteFile(filepath.Join(root, folder, "config.json"), []byte("bad"), 0644))
	check(t, exec.Command("git", "-C", root, "add", "-f", ".mnemic/config.json").Run())
	if _, err := Register(home, root, "00000000-0000-0000-0000-000000000001"); !errors.Is(err, ErrTracked) {
		t.Fatal(err)
	}
}
