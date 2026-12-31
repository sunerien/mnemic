package memory

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func onlyReview(t *testing.T, s *Store) ReviewCard {
	t.Helper()
	rows, err := s.ReviewCards(t.Context(), Filter{Limit: 5})
	if err != nil || len(rows) != 1 {
		t.Fatal(len(rows), err)
	}
	return rows[0]
}

func TestReviewDetailsAndFirstProposal(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "private"), "one", true)
	a := sample("Proposed choice")
	a.Confidence = .4
	r, err := s.Observe(ctx, a, "DOCUMENT", true)
	if err != nil {
		t.Fatal(err)
	}
	card := onlyReview(t, s)
	if !card.First || card.Stale || card.Expired || card.ID != r.EvidenceID || card.Existing != nil || card.Proposal == nil || card.Proposal.Source != "DOCUMENT" || card.Proposal.Score.Confidence != .4 || card.Received.IsZero() || card.Version == "" {
		t.Fatal(card)
	}
	if err = s.ReviewGuarded(ctx, card.ID, card.Version, true, false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	if err = s.ReviewGuarded(ctx, card.ID, card.Version, true, true); err != nil {
		t.Fatal(err)
	}
	keep(t, s, "Alternative", a.Key)
	clash := onlyReview(t, s)
	e := clash.Existing
	if clash.First || clash.Stale || clash.Expired || clash.Current != a.Value || clash.Candidate != "Alternative" || clash.Proposal != nil || e == nil || e.ID != r.EvidenceID || e.Source != "USER_CORRECTION" || e.Confidence == nil || *e.Confidence != 1 || e.Recorded.IsZero() || e.Valid.IsZero() {
		t.Fatal(clash)
	}
	if err = s.ReviewGuarded(ctx, clash.ID, clash.Version, false, true); err != nil {
		t.Fatal(err)
	}
	if err = s.ReviewGuarded(ctx, clash.ID, clash.Version, true, true); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestGuardedReviewRejectsStaleAndExpired(t *testing.T) {
	ctx := t.Context()
	for _, tc := range []struct{ first, expired bool }{{true, true}, {false, true}, {true, false}, {false, false}} {
		s := open(t, filepath.Join(t.TempDir(), "db"), "one", true)
		a := sample("Alternative")
		a.Confidence = .42
		if !tc.first {
			keep(t, s, "Original", a.Key)
		}
		r, err := s.Observe(ctx, a, "DOCUMENT", true)
		if err != nil {
			t.Fatal(err)
		}
		prev := onlyReview(t, s)
		if tc.expired {
			table := "evidence"
			if tc.first {
				table = "proposals"
			}
			if _, err := s.db.Exec("UPDATE "+table+" SET received=? WHERE id=?", time.Now().Add(-8*24*time.Hour).UTC().Format(time.RFC3339Nano), r.EvidenceID); err != nil {
				t.Fatal(err)
			}
		} else if tc.first {
			keep(t, s, "New value", a.Key)
		} else {
			c := keep(t, s, "New value", a.Key)
			if err = s.Review(ctx, c.EvidenceID, true, true); err != nil {
				t.Fatal(err)
			}
		}
		next := onlyReview(t, s)
		if next.Version == prev.Version || next.Expired != tc.expired || next.Stale == tc.expired || next.First != tc.first {
			t.Fatal(tc, next)
		}
		if !tc.expired && (next.Existing == nil || next.Current != "New value") {
			t.Fatal("new anchor missing")
		}
		for _, card := range []ReviewCard{prev, next} {
			if err = s.ReviewGuarded(ctx, card.ID, card.Version, true, true); !errors.Is(err, ErrConflict) {
				t.Fatal(tc, err)
			}
		}
		if err = s.ReviewGuarded(ctx, next.ID, next.Version, false, true); err != nil {
			t.Fatal(err)
		}
	}
}

func TestGuardedReviewOnceAcrossConnections(t *testing.T) {
	ctx := t.Context()
	dir := filepath.Join(t.TempDir(), "db")
	s := open(t, dir, "one", true)
	second := open(t, dir, "one", false)
	rec := keep(t, s, "Original", "db")
	keep(t, s, "Manual update", "db")
	if _, err := s.db.Exec("UPDATE evidence SET received='2020-03-01T11:00:00Z' WHERE id IN (SELECT id FROM pending)"); err != nil {
		t.Fatal(err)
	}
	c := onlyReview(t, s)
	if c.Expired || c.Proposal != nil {
		t.Fatal("explicit proposal was aged out")
	}
	results := make(chan error, 2)
	for _, store := range []*Store{s, second} {
		go func() { results <- store.ReviewGuarded(ctx, c.ID, c.Version, true, true) }()
	}
	var conflicts, writes int
	for range 2 {
		if err := <-results; err == nil {
			writes++
		} else if errors.Is(err, ErrConflict) {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	current, err := s.Get(ctx, rec.Decisions[0].BeliefID)
	if err != nil || conflicts != 1 || writes != 1 || current.Revision != 2 || current.EvidenceCount != 2 || current.EvidenceID != c.ID {
		t.Fatal(current, err)
	}
	history, err := s.History(ctx, current.ID)
	if err != nil || len(history) != 2 || history[1].EvidenceID != rec.EvidenceID {
		t.Fatal(history, err)
	}
}
