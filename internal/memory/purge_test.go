package memory

import (
	"bytes"
	"errors"
	"path/filepath"
	"testing"
)

func TestPurgeRequiresSoftDeletionAndRemovesRecordGraph(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "m")
	s := open(t, root, "p", true)
	a := sample("SQLite")
	a.Entities = []string{"tag"}
	a.EventID = sourceID
	r, err := s.Observe(ctx, a, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	id := r.Decisions[0].BeliefID
	if err = s.SetProfile(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Consolidate(ctx, true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Search(ctx, "SQLite", SearchOptions{Hybrid: true, Reinforce: true, Confirm: true, Trace: true}); err != nil {
		t.Fatal(err)
	}
	if err = s.Purge(ctx, id, true); !errors.Is(err, ErrConflict) {
		t.Fatal("active", err)
	}
	keep(t, s, "replace", "stack")
	second := keep(t, s, "keep", "unrelated")
	if _, err = s.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if err = s.Purge(ctx, id, false); !errors.Is(err, ErrConfirm) {
		t.Fatal("unconfirmed", err)
	}
	if _, err = s.db.Exec("CREATE TRIGGER rollback_purge BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'test'); END"); err != nil {
		t.Fatal(err)
	}
	if err = s.Purge(ctx, id, true); err == nil {
		t.Fatal("purge committed")
	}
	if vs, err := s.History(ctx, id); err != nil || len(vs) != 1 {
		t.Fatal(err, vs)
	}
	if _, err = s.db.Exec("DROP TRIGGER rollback_purge"); err != nil {
		t.Fatal(err)
	}
	if err = s.Purge(ctx, id, true); err != nil {
		t.Fatal(err)
	}
	s.Close()
	s = open(t, root, "p", false)
	for _, table := range []string{"gate_results", "profile_members", "pending", "proposals", "evidence_meta", "evidence_entities", "reinforcement", "event_receipts", "pragma_foreign_key_check"} {
		var n int
		if err = s.db.QueryRow("SELECT count(*) FROM " + table).Scan(&n); err != nil || n != 0 {
			t.Fatal(table, n, err)
		}
	}
	if _, err = s.History(ctx, id); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err = s.Get(ctx, second.Decisions[0].BeliefID); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Observe(ctx, a, "PROJECT_FILE", true); !errors.Is(err, ErrConflict) {
		t.Fatal("replayed retired event", err)
	}
	if v, err := s.Profile(ctx, 1); err != nil || v.Unavailable != 1 {
		t.Fatal(err, v)
	}
	if err = s.Purge(ctx, id, true); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err = s.SetDeleted(ctx, id, false, true); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}
func TestPurgeImported(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	if _, err := s.Import(t.Context(), bytes.NewReader(legacySample(t)), sourceID, true); err != nil {
		t.Fatal(err)
	}
	if err := s.Purge(t.Context(), "01910000-1000-7000-8000-000000000023", true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Get(t.Context(), activeID); err != nil {
		t.Fatal(err)
	}
}
