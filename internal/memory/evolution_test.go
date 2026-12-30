package memory

import (
	"errors"
	"math"
	"path/filepath"
	"testing"
	"time"
)

func TestEvolutionTimeline(t *testing.T) {
	ctx := t.Context()
	home := filepath.Join(t.TempDir(), "db")
	s := open(t, home, "demo", true)
	original := sample("SQLite")
	original.Confidence = .75
	first, err := s.Observe(ctx, original, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	id := first.Decisions[0].BeliefID
	repeat, err := s.Observe(ctx, original, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	late := sample("MariaDB")
	late.Valid = original.Valid.Add(-time.Hour)
	if _, err = s.Observe(ctx, late, "PROJECT_FILE", true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Observe(ctx, sample("MySQL"), "DOCUMENT", true); err != nil {
		t.Fatal(err)
	}
	next, err := s.Observe(ctx, sample("Redis"), "USER_EXPLICIT", true)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	s = open(t, home, "demo", false)
	entries, err := s.Timeline(ctx, id, Filter{Limit: 10})
	if err != nil || len(entries) != 5 {
		t.Fatal(err, entries)
	}
	for i, v := range []float64{.9, .65, .85, .85, .75} {
		row := entries[i]
		if row.After == nil || math.Abs(*row.After-v) > 1e-9 || row.Policy == "" || row.Authority == 0 {
			t.Fatal(i, row)
		}
		if i < 4 && (row.Confirmed == nil || !row.Confirmed.Equal(entries[3].Recorded)) {
			t.Fatal(i, row)
		}
	}
	if entries[0].EvidenceID != next.EvidenceID || entries[0].Previous != first.EvidenceID || entries[3].EvidenceID != repeat.EvidenceID || entries[4].Before != nil || entries[4].Confirmed != nil {
		t.Fatal(entries)
	}
	if entries[2].Reason != "late_evidence" || entries[2].Revision != 0 || entries[2].ValidUntil == nil || !entries[2].ValidUntil.Equal(original.Valid) {
		t.Fatal(entries[2])
	}
	if entries[4].RecordedUntil == nil || !entries[4].RecordedUntil.Equal(entries[0].Recorded) || entries[4].ValidUntil == nil || !entries[4].ValidUntil.Equal(entries[0].Valid) {
		t.Fatal(entries[4])
	}
	if page, err := s.Timeline(ctx, id, Filter{Limit: 1, Offset: 3}); err != nil || len(page) != 1 || page[0].EvidenceID != repeat.EvidenceID {
		t.Fatal(err, page)
	}
	if _, err = s.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Timeline(ctx, id, Filter{Limit: 1}); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}

func TestEvolutionRollback(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "demo"), "demo", true)
	id := keep(t, s, "old", "key").Decisions[0].BeliefID
	p := keep(t, s, "new", "key").Decisions[0].PendingID
	if _, err := s.db.Exec("CREATE TRIGGER deny_trace BEFORE INSERT ON decision_trace BEGIN SELECT RAISE(ABORT,'test'); END;"); err != nil {
		t.Fatal(err)
	}
	if err := s.Review(t.Context(), p, true, true); err == nil {
		t.Fatal("committed without trace")
	}
	if m, err := s.Get(t.Context(), id); err != nil || m.Revision != 1 || m.CurrentValue != "old" {
		t.Fatal(err, m)
	}
	if list, err := s.Pending(t.Context(), Filter{Limit: 3}); err != nil || len(list) != 1 {
		t.Fatal(err, list)
	}
}

func TestForgettingAfterConfirmation(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "demo"), "demo", true)
	c := sample("SQLite")
	c.Kind = "progress"
	r, err := s.Observe(ctx, c, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	id := r.Decisions[0].BeliefID
	then := time.Now().Add(-14 * 24 * time.Hour)
	if _, err = s.db.Exec("UPDATE records SET created_at=? WHERE id=?", then.Format(time.RFC3339Nano), id); err != nil {
		t.Fatal(err)
	}
	check := func(want float64) {
		a, err := s.Search(ctx, "stack", SearchOptions{Hybrid: true, Decay: true})
		if err != nil || len(a.Ranking) != 1 || math.Abs(*a.Ranking[0].Projected-want) > .0001 {
			t.Fatalf("want %.2f got %+v %v", want, a, err)
		}
	}
	check(.2)
	opt := SearchOptions{Hybrid: true, Decay: true, MinSalience: .4}
	if a, err := s.Search(ctx, "stack", opt); err != nil || !a.Abstained {
		t.Fatal(err, a)
	}
	if m, err := s.Get(ctx, id); err != nil || m.CurrentValue != "SQLite" {
		t.Fatal(err, m)
	}
	if _, err = s.Observe(ctx, c, "PROJECT_FILE", true); err != nil {
		t.Fatal(err)
	}
	check(.8)
	if a, err := s.Search(ctx, "stack", opt); err != nil || a.Abstained {
		t.Fatal(err, a)
	}
	opt.Decay = false
	if _, err := s.Search(ctx, "stack", opt); !errors.Is(err, ErrInvalid) {
		t.Fatal("salience requires decay")
	}
}

func TestCorruptScoresCannotReachReviewOrConsolidation(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	c := sample("a specific candidate")
	c.Confidence = .5
	r, err := s.Observe(ctx, c, "PROJECT_FILE", true)
	if err != nil || r.Decisions[0].Decision != "PENDING" {
		t.Fatal(r, err)
	}
	if _, err = s.Observe(ctx, sample(c.Value), "USER_EXPLICIT", true); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"future_utility", "novelty", "specificity", "confidence", "importance"} {
		if _, err = s.db.Exec("UPDATE gate_results SET scores=json_set(scores,?,2) WHERE id=?", "$."+field, r.EvidenceID); err != nil {
			t.Fatal(err)
		}
		if _, err = s.Pending(ctx, Filter{Limit: 1}); !errors.Is(err, ErrUnsafe) {
			t.Errorf("accepted corrupt %s: %v", field, err)
		}
		if _, err = s.Consolidate(ctx, false); !errors.Is(err, ErrUnsafe) {
			t.Errorf("consolidation accepted corrupt %s: %v", field, err)
		}
		if _, err = s.db.Exec("UPDATE gate_results SET scores=json_set(scores,?,0.5) WHERE id=?", "$."+field, r.EvidenceID); err != nil {
			t.Fatal(err)
		}
	}
}

func TestReviewDoesNotPublishDamagedMetadata(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	c := sample("my pending proposal")
	c.Confidence = .5
	r, err := s.Observe(ctx, c, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.db.Exec("UPDATE gate_results SET scores=json_set(scores,'$.future_utility',-1)"); err != nil {
		t.Fatal(err)
	}
	if err = s.Review(ctx, r.EvidenceID, true, true); !errors.Is(err, ErrUnsafe) {
		t.Fatal("invalid metadata accepted", err)
	}
	if m, err := s.List(ctx, Filter{Limit: 1}); err != nil || len(m) != 0 {
		t.Fatal(m, err)
	}
	if err = s.Review(ctx, r.EvidenceID, false, true); err != nil {
		t.Fatal("operator could not discard the corrupt proposal", err)
	}
}
