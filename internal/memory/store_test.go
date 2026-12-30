package memory

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func open(t *testing.T, home, project string, create bool) *Store {
	t.Helper()
	s, err := Open(home, project, create)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func keep(t *testing.T, s *Store, text, key string) Receipt {
	t.Helper()
	v, err := s.Retain(t.Context(), text, key, true)
	if err != nil {
		t.Fatal(err)
	}
	if v.EvidenceID == "" || len(v.Decisions) != 1 || v.ProjectID != s.ID {
		t.Fatalf("bad receipt %+v", v)
	}
	return v
}

func TestSession(t *testing.T) {
	ctx := t.Context()
	dir := filepath.Join(t.TempDir(), "private")
	if _, err := Open(dir, "atlas", false); !errors.Is(err, ErrUninitialized) {
		t.Fatalf("implicit create: %v", err)
	}
	s := open(t, dir, "atlas", true)
	first := keep(t, s, "Atlas uses SQLite.", "database")
	id := first.Decisions[0].BeliefID
	if id == "" || first.Decisions[0].Route != "created" {
		t.Fatal(first)
	}
	if keep(t, s, "Atlas uses SQLite.", "database").Decisions[0].Route != "merged" {
		t.Fatal("duplicate")
	}
	s.Close()
	s = open(t, dir, "atlas", false)
	list, err := s.List(ctx, Filter{Limit: 20})
	if err != nil || len(list) != 1 || list[0].EvidenceCount != 2 || list[0].ID != id {
		t.Fatal(list, err)
	}
	result, err := s.Recall(ctx, "Atlas database")
	if err != nil || result.Abstained || len(result.Memories) != 1 || result.Memories[0].CurrentValue != "Atlas uses SQLite." {
		t.Fatal(result, err)
	}
	foreign := open(t, dir, "other", true)
	if _, err = foreign.Get(ctx, id); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err = foreign.SetDeleted(ctx, id, true, true); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if a, err := foreign.Recall(ctx, "Atlas"); err != nil || !a.Abstained || a.Memories == nil {
		t.Fatal(a, err)
	}
	foreign.Close()
	if err = os.Rename(filepath.Join(dir, "project-other.db"), filepath.Join(dir, "project-foreign.db")); err != nil {
		t.Fatal(err)
	} else {
		if _, err = Open(dir, "foreign", false); err == nil {
			t.Fatal("project name mismatch accepted")
		}
	}
}

func TestReviewAndRestore(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "private"), "atlas", true)
	id := keep(t, s, "SQLite", "db").Decisions[0].BeliefID
	a := keep(t, s, "PostgreSQL", "db").Decisions[0]
	b := keep(t, s, "MariaDB", "db").Decisions[0]
	if a.Decision != "PENDING" || a.PendingID == "" || a.PendingID == b.PendingID {
		t.Fatal(a, b)
	}
	m, err := s.Get(ctx, id)
	if err != nil || m.CurrentValue != "SQLite" {
		t.Fatal(m, err)
	}
	if err = s.Review(ctx, a.PendingID, true, false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	if err = s.Review(ctx, a.PendingID, true, true); err != nil {
		t.Fatal(err)
	}
	if err = s.Review(ctx, b.PendingID, true, true); !errors.Is(err, ErrConflict) {
		t.Fatal("stale", err)
	}
	if err = s.Review(ctx, b.PendingID, false, true); err != nil {
		t.Fatal(err)
	}
	history, err := s.History(ctx, id)
	if err != nil || len(history) != 2 || history[0].Value != "PostgreSQL" || history[1].Value != "SQLite" {
		t.Fatal(history, err)
	}
	if a, err := s.Recall(ctx, "SQLite"); err != nil || !a.Abstained {
		t.Fatal(a, err)
	}
	if _, err = s.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Get(ctx, id); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err = s.Retain(ctx, "SQL Server", "db", true); !errors.Is(err, ErrDeleted) {
		t.Fatal(err)
	}
	if r, err := s.Recall(ctx, "PostgreSQL"); err != nil || !r.Abstained {
		t.Fatal(r, err)
	}
	if _, err = s.SetDeleted(ctx, id, false, true); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Recall(ctx, "POSTGRESQL"); err != nil || r.Abstained {
		t.Fatal(r, err)
	}
}

func TestDenialAndBounds(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "private"), "p", true)
	ctx := t.Context()
	if _, err := s.Retain(ctx, "do not persist", "", false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	var n int
	if err := s.db.QueryRow("select count(*) from audit where outcome='denied'").Scan(&n); err != nil || n != 1 {
		t.Fatal(err, n)
	}
	if err := s.db.QueryRow("select count(*) from evidence").Scan(&n); err != nil || n != 0 {
		t.Fatal(err, n)
	}
	for _, bad := range []string{"", "  ", "bad\x00text", strings.Repeat("a", 8193), "\x1b[2J", "sk-" + strings.Repeat("a", 28), "password=private"} {
		if _, err := s.Retain(ctx, bad, "", true); err == nil {
			t.Fatal("bad text accepted")
		}
	}
	for _, bad := range []string{"../db", "a?b", "..", "x/y", "", "A"} {
		if _, err := Open(filepath.Join(t.TempDir(), "private"), bad, true); err == nil {
			t.Fatal(bad)
		}
	}
	for _, limit := range []int{-1, 101} {
		if _, err := s.List(ctx, Filter{Limit: limit}); err == nil {
			t.Fatal(limit)
		}
	}
}

func TestSearch(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "private"), "p", true)
	ctx := t.Context()
	keep(t, s, "项目数据库选用 PostgreSQL，完成度 90%。", "")
	keep(t, s, "仓库使用 Go 语言", "")
	for _, q := range []string{"数", "数据库", "数据库选用", "postgresql", "GO", "项目数据库"} {
		r, err := s.Recall(ctx, q)
		if err != nil || r.Abstained || len(r.Memories) != 1 {
			t.Fatal(q, r, err)
		}
	}
	for _, q := range []string{"*", "%", "\"", "unrelated", "NEAR(a b)"} {
		r, err := s.Recall(ctx, q)
		if err != nil || !r.Abstained {
			t.Fatal(q, r, err)
		}
	}
	rows, err := s.List(ctx, Filter{Limit: 20, Q: "%"})
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
}

func TestConcurrentWrites(t *testing.T) {
	d := filepath.Join(t.TempDir(), "private")
	a := open(t, d, "p", true)
	b := open(t, d, "p", false)
	var wg sync.WaitGroup
	ctx := context.Background()
	for i := range 12 {
		wg.Go(func() {
			s := []*Store{a, b}[i%2]
			if _, err := s.Retain(ctx, "one claim", "", true); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	rows, err := a.List(ctx, Filter{Limit: 20})
	if err != nil || len(rows) != 1 || rows[0].EvidenceCount != 12 {
		t.Fatal(rows, err)
	}
}

func TestRollbackOnAuditFailure(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "private"), "p", true)
	if _, err := s.db.Exec("DROP TABLE audit"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Retain(t.Context(), "never here", "", true); err == nil {
		t.Fatal("no audit")
	}
	rows, err := s.List(t.Context(), Filter{Limit: 20})
	if err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
}

func TestStorageBoundaries(t *testing.T) {
	d := filepath.Join(t.TempDir(), "private")
	s := open(t, d, "a", true)
	if _, err := s.db.Exec("PRAGMA user_version=999"); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if _, err := Open(d, "a", true); !errors.Is(err, ErrUnsafe) {
		t.Fatal("future version", err)
	}
	if err := os.Symlink(filepath.Join(d, "project-a.db"), filepath.Join(d, "project-b.db")); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(d, "b", true); !errors.Is(err, ErrUnsafe) {
		t.Fatal("symlink", err)
	}
}

func TestConcurrentApproval(t *testing.T) {
	ctx := t.Context()
	dir := filepath.Join(t.TempDir(), "private")
	a := open(t, dir, "demo", true)
	b := open(t, dir, "demo", false)
	id := keep(t, a, "old", "Topic").Decisions[0].BeliefID
	ids := []string{keep(t, a, "first", "topic").Decisions[0].PendingID, keep(t, b, "second", "TOPIC").Decisions[0].PendingID}
	results := make(chan error, 2)
	for i, db := range []*Store{a, b} {
		go func() { results <- db.Review(ctx, ids[i], true, true) }()
	}
	var ok, stale int
	for range 2 {
		switch err := <-results; {
		case err == nil:
			ok++
		case errors.Is(err, ErrConflict):
			stale++
		default:
			t.Fatal(err)
		}
	}
	current, err := a.Get(ctx, id)
	if err != nil || ok != 1 || stale != 1 || current.Revision != 2 || current.EvidenceCount != 2 {
		t.Fatal(ok, stale, current, err)
	}
	pending, err := a.Pending(ctx, Filter{Limit: 20})
	if err != nil || len(pending) != 1 || pending[0].Candidate == current.CurrentValue || pending[0].Revision != 2 || pending[0].Base != 1 {
		t.Fatal(pending, err)
	}
}

func TestDeleteRollback(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "private"), "atlas", true)
	id := keep(t, s, "original", "choice").Decisions[0].BeliefID
	keep(t, s, "pending value", "choice")
	if _, err := s.db.Exec("DROP TABLE audit"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetDeleted(t.Context(), id, true, true); err == nil {
		t.Fatal("lost audit")
	}
	if r, err := s.Recall(t.Context(), "original"); err != nil || r.Abstained {
		t.Fatal(r, err)
	}
	if p, err := s.Pending(t.Context(), Filter{Limit: 1}); err != nil || len(p) != 1 {
		t.Fatal(p, err)
	}
}
