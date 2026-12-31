package memory

import (
	"errors"
	"path/filepath"
	"testing"
)

func managed(t *testing.T, s *Store, deleted bool) ManagedMemory {
	t.Helper()
	cards, err := s.ManagedList(t.Context(), Filter{Limit: 3, Deleted: deleted})
	if err != nil || len(cards) != 1 {
		t.Fatalf("list %d: %v", len(cards), err)
	}
	return cards[0]
}
func previewAction(t *testing.T, s *Store, action, value string) MemoryChange {
	t.Helper()
	card := managed(t, s, action == "restore")
	change, err := s.PreviewAction(t.Context(), card.ID, card.Version, action, value)
	if err != nil || change.Current != card {
		t.Fatalf("preview %s %v", action, err)
	}
	return change
}
func TestManageCorrectionsAndVisibility(t *testing.T) {
	ctx := t.Context()
	home := filepath.Join(t.TempDir(), "db")
	s := open(t, home, "one", true)
	a := keep(t, s, "Use SQLite for development", "")
	id := a.Decisions[0].BeliefID
	edit := previewAction(t, s, "edit", " Use SQLite ")
	if edit.Proposed != "Use SQLite" {
		t.Fatal("confirmation must show normalized text")
	}
	if err := s.ApplyAction(ctx, edit, false); !errors.Is(err, ErrConfirm) {
		t.Fatal("missing approval", err)
	}
	if err := s.ApplyAction(ctx, edit, true); err != nil {
		t.Fatal(err)
	}
	hist, err := s.History(ctx, id)
	if err != nil || len(hist) != 2 || hist[0].Value != "Use SQLite" || hist[1].EvidenceID != a.EvidenceID || hist[1].Value != "Use SQLite for development" {
		t.Fatal(hist, err)
	}
	trace, err := s.ActiveTimeline(ctx, id, Filter{Limit: 10})
	if err != nil || len(trace) != 2 || !trace[0].Reviewed || trace[0].Source != "USER_CORRECTION" || trace[0].Intent != "CORRECT" {
		t.Fatal(trace, err)
	}
	replay, err := s.Replay(ctx, id, Window{})
	if err != nil || replay.Selected == nil || replay.Selected.Value != "Use SQLite" {
		t.Fatal(replay, err)
	}
	if err = s.ApplyAction(ctx, edit, true); !errors.Is(err, ErrConflict) {
		t.Fatal("replayed edit", err)
	}
	apply := func(action string) {
		t.Helper()
		if err := s.ApplyAction(ctx, previewAction(t, s, action, ""), true); err != nil {
			t.Fatal(action, err)
		}
	}
	apply("pin")
	if !managed(t, s, false).Pinned {
		t.Fatal("pin not persisted")
	}
	if _, err = s.Profile(ctx, 0); !errors.Is(err, ErrNotFound) {
		t.Fatal("pin automatically published")
	}
	if _, err = s.Consolidate(ctx, true); err != nil {
		t.Fatal(err)
	}
	visible := func(n int) {
		t.Helper()
		p, err := s.Profile(ctx, 0)
		if err != nil || len(p.Items) != n {
			t.Fatal(p, err)
		}
	}
	visible(1)
	stale := previewAction(t, s, "edit", "Different")
	apply("delete")
	visible(0)
	if r, err := s.Recall(ctx, "SQLite"); err != nil || !r.Abstained {
		t.Fatal(r, err)
	}
	deleted := managed(t, s, true)
	for _, op := range []string{"edit", "pin", "delete", "purge", "unpin"} {
		if _, err = s.PreviewAction(ctx, id, deleted.Version, op, ""); err == nil {
			t.Fatal("allowed ", op)
		}
	}
	if err := s.ApplyAction(ctx, stale, true); !errors.Is(err, ErrConflict) {
		t.Fatal("resurrected", err)
	}
	apply("restore")
	visible(1)
	if err := s.ApplyAction(ctx, stale, true); !errors.Is(err, ErrConflict) {
		t.Fatal("ABA", err)
	}
	apply("unpin")
	visible(0)
	if r, err := s.Recall(ctx, "SQLite"); err != nil || len(r.Memories) != 1 || r.Memories[0].Revision != 2 {
		t.Fatal(r, err)
	}
}

func TestManageConcurrentCorrection(t *testing.T) {
	home := filepath.Join(t.TempDir(), "db")
	s := open(t, home, "one", true)
	id := keep(t, s, "Original", "topic").Decisions[0].BeliefID
	second := open(t, home, "one", false)
	edits := []MemoryChange{previewAction(t, s, "edit", "Value A"), previewAction(t, second, "edit", "Value B")}
	errs := make(chan error, 2)
	for i, db := range []*Store{s, second} {
		go func() { errs <- db.ApplyAction(t.Context(), edits[i], true) }()
	}
	var success, conflicts int
	for range 2 {
		switch err := <-errs; {
		case err == nil:
			success++
		case errors.Is(err, ErrConflict):
			conflicts++
		default:
			t.Fatal(err)
		}
	}
	h, err := s.History(t.Context(), id)
	if success != 1 || conflicts != 1 || err != nil || len(h) != 2 {
		t.Fatal(success, conflicts, h, err)
	}
	if _, err = s.PreviewAction(t.Context(), id, edits[0].Current.Version, "delete", ""); !errors.Is(err, ErrConflict) {
		t.Fatal("stale list", err)
	}
}

func TestManageStructuredValidationAndRollback(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "private"), "one", true)
	c := sample(`{"pool":3}`)
	c.Subject = "app"
	c.JSON = true
	if _, err := s.Observe(ctx, c, "PROJECT_FILE", true); err != nil {
		t.Fatal(err)
	}
	a := managed(t, s, false)
	for _, bad := range []string{"", "not json", `{"password":"example"}`, `{"pool":3}`, `{"pool":3,"pool":4}`} {
		if _, err := s.PreviewAction(ctx, a.ID, a.Version, "edit", bad); err == nil {
			t.Fatal("invalid value accepted")
		}
	}
	change := previewAction(t, s, "edit", `{"pool":4}`)
	if _, err := s.db.Exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'fail'); END"); err != nil {
		t.Fatal(err)
	}
	if err := s.ApplyAction(ctx, change, true); err == nil || managed(t, s, false) != a {
		t.Fatal("partial write", err)
	}
	if _, err := s.db.Exec("DROP TRIGGER fail_audit"); err != nil {
		t.Fatal(err)
	}
	if err := s.ApplyAction(ctx, change, true); err != nil {
		t.Fatal(err)
	}
	trace, err := s.ActiveTimeline(ctx, a.ID, Filter{Limit: 2})
	if err != nil || len(trace) != 2 || trace[0].Subject != "app" || !trace[0].JSON || trace[0].Attribute != c.Key {
		t.Fatal(trace, err)
	}
}

func TestManagedDeleteMustNotRejectUnseenProposal(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "private"), "one", true)
	keep(t, s, "Original", "feature")
	first := keep(t, s, "A", "feature")
	drop := previewAction(t, s, "delete", "")
	if err := s.Review(ctx, first.EvidenceID, false, true); err != nil {
		t.Fatal(err)
	}
	keep(t, s, "B", "feature")
	if err := s.ApplyAction(ctx, drop, true); !errors.Is(err, ErrConflict) {
		t.Fatal("different proposal silently rejected", err)
	}
	if pending, err := s.Pending(ctx, Filter{Limit: 5}); err != nil || len(pending) != 1 || pending[0].Candidate != "B" {
		t.Fatal(pending, err)
	}
}
